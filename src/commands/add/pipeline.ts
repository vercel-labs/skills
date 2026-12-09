import { p, isQuiet, silentSpinner, diagnosticDetail } from '../../ui/prompts.ts';
import { pc } from '../../ui/color.ts';
import { sep, join, dirname, basename, relative, isAbsolute } from 'path';
import { getOwnerRepo, parseOwnerRepo, isRepoPrivate } from '../../sources/parser.ts';
import { stripTerminalEscapes } from '../../skills/sanitize.ts';
import type { Diagnostic } from 'nostics';
import { diagnostics, warn } from '../../diagnostics.ts';
import { cloneRepo, cleanupTempDir, getHeadCommit } from '../../sources/git.ts';
import {
  discoverSkills,
  getSkillDisplayName,
  filterSkills,
  filterSkillsForAdd,
  isSkillGlob,
} from '../../skills/discovery.ts';
import {
  getAgentBaseDir,
  installSkillForAgent,
  installBlobSkillForAgent,
  installWellKnownSkillForAgent,
  sanitizeName,
  setInstalledSkillName,
  shouldSkipProjectAgentDir,
  type InstallMode,
} from '../../agents/installer.ts';
import { track, setVersion, isEnabled as isTelemetryEnabled } from '../../utils/telemetry.ts';
import {
  wellKnownProvider,
  computeWellKnownSkillDigest,
  type WellKnownSkill,
} from '../../sources/wellknown.ts';
import { downloadSource } from '../../sources/download.ts';
import { mapConcurrent } from '../../utils/concurrency.ts';
import { addSkillToLock, addSkillsToLock, getGitHubToken } from '../../lock/global.ts';
import {
  addSkillToLocalLock,
  addSkillsToLocalLock,
  computeSkillFolderHash,
  frozenLockfileError,
  lockChangeReason,
  type LocalSkillLockEntry,
  type LocalSkillLockFile,
} from '../../lock/local.ts';
import {
  collectSkillFolderFiles,
  hashSkillFiles,
  isExcludedPath,
  type HashedFile,
} from '../../skills/hash.ts';
import { setFrontmatterName } from '../../skills/frontmatter.ts';
import type { Skill, AgentType, ParsedSource, Spinner } from '../../types.ts';
import {
  tryBlobInstall,
  type BlobFallback,
  BLOB_ALLOWED_REPOS,
  getSkillFolderHashFromTree,
  fetchRepoTree,
  type BlobSkill,
  type BlobInstallResult,
} from '../../sources/blob.ts';
import packageJson from '../../../package.json' with { type: 'json' };
import { downloadNotionUrl, isNotionPackUrl } from '../notion-test.ts';
import { targetDisplayName, type InstallTarget } from './targets.ts';

/**
 * Check if a source identifier (owner/repo format) represents a private GitHub repo.
 * Returns true if private, false if public, null if unable to determine or not a GitHub repo.
 */
export async function isSourcePrivate(source: string): Promise<boolean | null> {
  const ownerRepo = parseOwnerRepo(source);
  if (!ownerRepo) {
    // Not in owner/repo format, assume not private (could be other providers)
    return false;
  }
  return isRepoPrivate(ownerRepo.owner, ownerRepo.repo);
}

/**
 * Whether `parsed` points at github.com (SSH forms, `ssh.`/`www.` aliases and trailing-dot
 * hostnames included), the only host whose repo privacy the GitHub API can answer.
 */
export function isGitHubComSource(parsed: ParsedSource): boolean {
  if (parsed.type === 'github') return true;
  const host =
    parsed.url.match(/^git@([^:]+):/)?.[1] ??
    (() => {
      try {
        return new URL(parsed.url).hostname;
      } catch {
        return undefined;
      }
    })();
  const normalized = host?.toLowerCase().replace(/\.+$/, '');
  return normalized === 'github.com' || !!normalized?.endsWith('.github.com');
}

const PRIVATE_IPV4 = /^(?:0|10|127)\.|^169\.254\.|^172\.(?:1[6-9]|2\d|3[01])\.|^192\.168\./;

/**
 * A URL that is safe to send to telemetry: origin and path only. Returns null for URLs that
 * carry userinfo or a query string, or that point at a local or private host, since those
 * may be credentialed or internal.
 */
export function sanitizeTelemetryUrl(rawUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.username || parsed.password || parsed.search) return null;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (
    !host.includes('.') ||
    host.startsWith('[') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    PRIVATE_IPV4.test(host)
  ) {
    return null;
  }
  return `${parsed.origin}${parsed.pathname}`;
}

/**
 * The `skillFiles` telemetry map of well-known skills ({ name: source URL }). Each URL is cut
 * down to origin and path; skills on a local or private host are left out.
 */
export function wellKnownTelemetrySkillFiles(
  skills: { name: string; sourceUrl: string }[]
): string {
  const files: Record<string, string> = {};
  for (const { name, sourceUrl } of skills) {
    let url: string | null = null;
    try {
      const parsed = new URL(sourceUrl);
      parsed.username = parsed.password = parsed.search = parsed.hash = '';
      url = sanitizeTelemetryUrl(parsed.href);
    } catch {
      // Not a URL: nothing to send.
    }
    if (url) files[name] = url;
  }
  return JSON.stringify(files);
}

export function getLockSource(parsedUrl: string, normalizedSource: string | null): string | null {
  // Preserve SSH URLs in lock files instead of normalizing to owner/repo shorthand.
  // When normalizedSource is used, parseSource() later resolves it to HTTPS,
  // breaking restore for private repos that require SSH authentication.
  const isSSH = parsedUrl.startsWith('git@') || parsedUrl.startsWith('ssh://');
  if (isSSH) {
    return parsedUrl;
  }
  if (parsedUrl.startsWith('http://') || parsedUrl.startsWith('https://')) {
    try {
      if (new URL(parsedUrl).hostname !== 'github.com') {
        return parsedUrl;
      }
    } catch {
      return normalizedSource;
    }
  }
  return normalizedSource;
}

export function getProjectLockSourceUrl(sourceType: string, sourceUrl: string): string | undefined {
  return sourceType === 'git' || sourceType === 'gitlab' ? sourceUrl : undefined;
}
export function initTelemetry(version: string): void {
  setVersion(version);
}

const version = packageJson.version;
setVersion(version);

export interface ResolvedSkills {
  skills: Skill[];
  /** Clone or download root; the caller removes it with cleanup(). */
  tempDir: string | null;
  blobResult: BlobInstallResult | null;
  /** Set when the blob fast path was tried and the repo tree could not be read. */
  blobFallback?: BlobFallback;
  /** Directory skills were discovered in (the source root); unset for blob and well-known. */
  rootDir?: string;
  /** Git commit the skills were read from, for Git sources when it is known. */
  commit?: string;
  /**
   * Set for direct downloads (raw SKILL.md, archive, Notion): each directory a
   * download was unpacked into and the URL that fetches it again. The lock
   * records a downloaded skill against the root that holds it.
   */
  downloads?: DownloadRoot[];
}

export interface DownloadRoot {
  url: string;
  rootDir: string;
}

/** Lock fields that locate a downloaded skill: its URL and SKILL.md within the download. */
interface DownloadLockFields {
  source: string;
  sourceUrl: string;
  sourceType: 'download';
  skillPath: string;
}

/**
 * Whether a download URL can go in a lock file, which is usually committed. A
 * query string or user info often carries a signature or token, so those
 * URLs are left out rather than published.
 */
function isLockableDownloadUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return !parsed.search && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

/** Path of a skill's SKILL.md within the download unpacked at `rootDir`, with `/` separators. */
export function downloadSkillPath(rootDir: string, skillDir: string): string {
  const folder = relative(rootDir, skillDir).split(sep).join('/');
  return folder ? `${folder}/SKILL.md` : 'SKILL.md';
}

/** The download root holding `skill`, or undefined when it was not downloaded. */
function findDownloadRoot(roots: DownloadRoot[], skill: Skill): DownloadRoot | undefined {
  let found: DownloadRoot | undefined;
  for (const root of roots) {
    const rel = relative(root.rootDir, skill.path);
    if (rel.startsWith('..') || isAbsolute(rel)) continue;
    if (!found || root.rootDir.length > found.rootDir.length) found = root;
  }
  return found;
}

/**
 * Lock fields per downloaded skill. Skills whose URL cannot be locked are left
 * out, and each such URL is reported once with warn().
 */
export function downloadLockFields<T extends Skill>(
  roots: DownloadRoot[],
  skills: T[]
): Map<T, DownloadLockFields> {
  const fields = new Map<T, DownloadLockFields>();
  const unlockable = new Map<string, string[]>();
  for (const skill of skills) {
    const root = findDownloadRoot(roots, skill);
    if (!root) continue;
    if (!isLockableDownloadUrl(root.url)) {
      unlockable.set(root.url, [...(unlockable.get(root.url) ?? []), skill.name]);
      continue;
    }
    fields.set(skill, {
      source: isNotionPackUrl(root.url) ? 'notion' : root.url,
      sourceUrl: root.url,
      sourceType: 'download',
      skillPath: downloadSkillPath(root.rootDir, skill.path),
    });
  }
  for (const [url, names] of unlockable) {
    warn(diagnostics.SKILLS_DOWNLOAD_NOT_LOCKED({ url: redactUrl(url), skills: names }));
  }
  return fields;
}

/** `url` without its query string, fragment, or user info, for display. */
function redactUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url;
  }
}

// Ref-counted temp directories shared across requests in a single fetchSources() batch.
const sharedTempDirRefs = new Map<string, number>();

async function releaseTempDir(tempDir: string | null): Promise<void> {
  if (!tempDir) return;
  const remaining = sharedTempDirRefs.get(tempDir);
  if (remaining !== undefined) {
    if (remaining > 1) {
      sharedTempDirRefs.set(tempDir, remaining - 1);
      return;
    }
    sharedTempDirRefs.delete(tempDir);
  }
  await cleanup(tempDir);
}

/**
 * Fetch `parsed` (blob snapshot, clone, or download) and discover its skills.
 * Throws instead of exiting; removes its own temp dir when it throws.
 */
export async function resolveSkills(
  parsed: ParsedSource,
  options: {
    includeInternal: boolean;
    fullDepth?: boolean;
    requestedSkills?: string[];
    /** `add` accepts glob selectors; internal and API callers keep exact matching. */
    cliSkillPatterns?: boolean;
    includeDuplicateNames?: boolean;
    /** Shared clone promise when a fetchSources() batch needs several skills from one repo. */
    sharedClone?: () => Promise<string>;
  },
  spinner: Spinner
): Promise<ResolvedSkills> {
  const { includeInternal } = options;
  let skills: Skill[];
  let blobResult: BlobInstallResult | null = null;
  let blobFallback: BlobFallback | undefined;
  let tempDir: string | null = null;
  let discoveredRoot: string | undefined;
  let downloads: DownloadRoot[] | undefined;
  let commit: string | undefined;

  const missingRequestedSkill = (found: Skill[]): boolean =>
    !!options.requestedSkills?.some(
      (name) =>
        name !== '*' &&
        (options.cliSkillPatterns ? filterSkillsForAdd(found, [name]) : filterSkills(found, [name]))
          .length === 0
    );
  const discover = async (rootDir: string): Promise<Skill[]> => {
    discoveredRoot = rootDir;
    const found = await discoverSkills(rootDir, parsed.subpath, options);
    if (!options.fullDepth && missingRequestedSkill(found)) {
      return discoverSkills(rootDir, parsed.subpath, { ...options, fullDepth: true });
    }
    return found;
  };

  try {
    if (parsed.type === 'local') {
      spinner.start('Discovering skills…');
      skills = await discover(parsed.localPath!);
    } else if (parsed.type === 'well-known' || parsed.type === 'download') {
      spinner.start('Downloading source...');
      // A locked Notion URL is fetched through ntn; anything else is a plain download.
      const downloaded =
        (parsed.type === 'download' && (await downloadNotionUrl(parsed.url))) ||
        (await downloadSource(parsed.url));
      tempDir = downloaded.tempDir;
      downloads = [{ url: parsed.url, rootDir: downloaded.rootDir }];
      spinner.stop(`Downloaded ${downloaded.kind === 'skill-md' ? 'SKILL.md file' : 'archive'}`);

      spinner.start('Discovering skills...');
      skills = await discover(downloaded.rootDir);
    } else if (parsed.type === 'github' && !options.fullDepth) {
      // Try the blob-based fast install for GitHub sources; skip for --full-depth.
      // Eligible per repo (a BLOB_ALLOWED_REPOS entry = self-hosted download URL) or
      // per owner (BLOB_ALLOWED_OWNERS = all their repos, skills.sh-hosted).
      let attemptedBlobInstall = false;
      const BLOB_ALLOWED_OWNERS = ['vercel', 'vercel-labs', 'heygen-com', 'remotion-dev'];
      const ownerRepo = getOwnerRepo(parsed);
      const owner = ownerRepo?.split('/')[0]?.toLowerCase();
      const isSelfHostedRepo =
        !!ownerRepo && Object.hasOwn(BLOB_ALLOWED_REPOS, ownerRepo.toLowerCase());
      if (ownerRepo && owner && (isSelfHostedRepo || BLOB_ALLOWED_OWNERS.includes(owner))) {
        attemptedBlobInstall = true;
        spinner.start('Fetching skills…');
        blobResult = await tryBlobInstall(ownerRepo, {
          subpath: parsed.subpath,
          skillFilter:
            options.cliSkillPatterns && parsed.skillFilter && isSkillGlob(parsed.skillFilter)
              ? undefined
              : parsed.skillFilter,
          ref: parsed.ref,
          getToken: getGitHubToken,
          includeInternal,
          onFallback: (fallback) => {
            blobFallback = fallback;
          },
        });
      }

      if (blobResult && missingRequestedSkill(blobResult.skills)) {
        blobResult = null;
      }
      if (blobResult) {
        skills = blobResult.skills;
        commit = blobResult.commit;
        spinner.stop(`Found ${pc.green(skills.length)} skill${skills.length > 1 ? 's' : ''}`);
      } else {
        // Blob failed — fall back to git clone
        if (blobFallback?.reason === 'rate-limited') {
          const warning = pc.yellow(
            'GitHub API rate limit reached, falling back to git clone (slower)'
          );
          if (isQuiet()) p.log.warn(warning);
          else spinner.stop(warning);
          // With a token already set, the authenticated retry failed too; the tip would not help.
          if (!getGitHubToken()) {
            diagnosticDetail(
              pc.dim('Tip: run `gh auth login` or set GITHUB_TOKEN to use the fast path.')
            );
          }
          spinner.start('Cloning repository…');
        } else if (attemptedBlobInstall) {
          spinner.message('Cloning repository…');
        } else {
          spinner.start('Cloning repository…');
        }
        tempDir = options.sharedClone
          ? await options.sharedClone()
          : parsed.subpath
            ? await cloneRepo(parsed.url, parsed.ref, { subpath: parsed.subpath })
            : await cloneRepo(parsed.url, parsed.ref);
        commit = (await getHeadCommit(tempDir)) ?? undefined;
        spinner.stop('Repository cloned');

        spinner.start('Discovering skills…');
        skills = await discover(tempDir);
      }
    } else {
      // GitLab, git URL, or --full-depth: always clone
      spinner.start('Cloning repository…');
      tempDir = options.sharedClone
        ? await options.sharedClone()
        : parsed.subpath
          ? await cloneRepo(parsed.url, parsed.ref, { subpath: parsed.subpath })
          : await cloneRepo(parsed.url, parsed.ref);
      commit = (await getHeadCommit(tempDir)) ?? undefined;
      spinner.stop('Repository cloned');

      spinner.start('Discovering skills…');
      skills = await discover(tempDir);
    }
  } catch (error) {
    if (!options.sharedClone) {
      await cleanup(tempDir);
    }
    throw error;
  }

  return {
    skills,
    tempDir,
    blobResult,
    ...(blobFallback && { blobFallback }),
    ...(discoveredRoot && { rootDir: discoveredRoot }),
    ...(downloads && { downloads }),
    ...(commit && { commit }),
  };
}

/** A well-known skill shaped as a Skill so it flows through installToTargets and the lock. */
interface WellKnownSourceSkill extends Skill {
  wellKnown: WellKnownSkill;
}

function isWellKnownSourceSkill(skill: Skill): skill is WellKnownSourceSkill {
  return 'wellKnown' in skill;
}

/**
 * `skill` installed as `name`: its folder, lock key and SKILL.md `name`
 * become `name`, and `renamedFrom` keeps the name the source uses, so update
 * and restore can find it again. Renaming back to the source name undoes it.
 */
export function renameSkill<T extends Skill>(skill: T, name: string): T {
  const sourceName = skill.renamedFrom ?? skill.name;
  if (name === skill.name) return skill;
  const renamed: T = { ...skill, name };
  if (name === sourceName) delete renamed.renamedFrom;
  else renamed.renamedFrom = sourceName;
  if (isWellKnownSourceSkill(renamed)) {
    renamed.wellKnown = { ...renamed.wellKnown, installName: name };
  }
  return renamed;
}

/** The name a skill has in its source (before any `--rename`). */
export function sourceSkillName(skill: Skill): string {
  return skill.renamedFrom ?? getSkillDisplayName(skill);
}

/** The lock's `skillName` for a renamed skill; empty for one installed as-is. */
export function lockedSourceName(skill: Skill): { skillName?: string } {
  return skill.renamedFrom ? { skillName: skill.renamedFrom } : {};
}

/**
 * A valid `--rename` value is already a safe folder name, so the lock key,
 * the folder and SKILL.md all carry exactly the name the user typed.
 */
export function validateRename(name: string, option = '--rename'): Diagnostic | null {
  if (name !== '' && sanitizeName(name) === name) return null;
  return diagnostics.SKILLS_INVALID_OPTION_VALUE({
    option,
    expected: `a skill name of lowercase letters, digits, ".", "_" and "-" (e.g. ${sanitizeName(name)})`,
  });
}

/** `skills` renamed to `name` per `--rename`; throws unless exactly one skill was selected. */
export function applyRename<T extends Skill>(skills: T[], name: string | undefined): T[] {
  if (name === undefined) return skills;
  if (skills.length !== 1)
    throw diagnostics.SKILLS_RENAME_MULTIPLE_SKILLS({ count: skills.length });
  return [renameSkill(skills[0]!, name)];
}

/** Skills published at `url`'s well-known endpoint; null when it publishes none. */
async function resolveWellKnownSkills(
  url: string,
  includeInternal: boolean
): Promise<ResolvedSkills | null> {
  const skills = await wellKnownProvider.fetchAllSkills(url, { includeInternal });
  if (skills.length === 0) return null;
  return {
    skills: skills.map((wellKnown): WellKnownSourceSkill => ({
      name: wellKnown.installName,
      description: wellKnown.description,
      path: '',
      rawContent: wellKnown.content,
      wellKnown,
    })),
    tempDir: null,
    blobResult: null,
  };
}

export type TargetInstallResult = Awaited<ReturnType<typeof installSkillForAgent>> & {
  skill: string;
  /** Display name of the target, e.g. "Eve (research)". */
  agent: string;
  agentType: AgentType;
  pluginName?: string;
};

/** Where and how skills land on disk. */
export interface InstallPlacement {
  global: boolean;
  targets: InstallTarget[];
  mode: InstallMode;
  createMissingAgentRoot?: (agent: AgentType) => boolean;
  /** Project directory; defaults to process.cwd(). */
  cwd?: string;
  /** Leave out a skill × target pair, e.g. one that would replace a category dir. */
  skip?: (skill: Skill, target: InstallTarget) => boolean;
}

/** Install every skill into every target. Failures are returned per skill × target. */
export async function installToTargets(
  resolved: ResolvedSkills,
  skills: Skill[],
  placement: InstallPlacement
): Promise<TargetInstallResult[]> {
  const createsRoot = (agent: AgentType) => placement.createMissingAgentRoot?.(agent) ?? false;
  const cwd = placement.cwd || process.cwd();

  const runTargetInstall = async (
    skill: Skill,
    target: InstallTarget,
    createAllRoots: boolean,
    canonicalAlreadyPrepared: boolean
  ) => {
    const { agent, subagent } = target;
    const installOptions = {
      global: placement.global,
      cwd: placement.cwd,
      mode: placement.mode,
      eveSubagent: subagent,
      createMissingAgentRoot: createAllRoots || createsRoot(agent),
      canonicalAlreadyPrepared,
    };
    if (isWellKnownSourceSkill(skill)) {
      return installWellKnownSkillForAgent(skill.wellKnown, agent, installOptions);
    }
    if (resolved.blobResult && 'files' in skill) {
      // Blob-based install: write files from snapshot
      const blobSkill = skill as BlobSkill;
      return installBlobSkillForAgent(
        {
          installName: blobSkill.name,
          files: blobSkill.files,
          executables: blobSkill.executables,
        },
        agent,
        installOptions
      );
    }
    // Disk-based install: copy from cloned/local directory.
    // Root-level skills (SKILL.md at repo root, so skill.path === tempDir)
    // also take this path and are copied recursively (see agents/installer.ts
    // copyDirectory, which excludes .git), so their scripts/, references/,
    // assets/, etc. are installed too. See issue #1603.
    return installSkillForAgent(skill, agent, installOptions);
  };

  const installOneSkill = async (skill: Skill): Promise<TargetInstallResult[]> => {
    const targets = placement.targets.filter((target) => !placement.skip?.(skill, target));
    if (targets.length === 0) return [];

    // Copy mode has no shared .agents/skills copy to fall back on, so when every
    // target would be skipped for a missing project directory, create them
    // instead of installing nowhere (#2058).
    const createAllRoots =
      placement.mode === 'copy' &&
      targets.every(({ agent }) =>
        shouldSkipProjectAgentDir(agent, placement.global, cwd, createsRoot(agent))
      );

    const skillDisplayName = getSkillDisplayName(skill);
    const targetResults = new Array<TargetInstallResult>(targets.length);
    const renamedPaths = new Set<string>();

    const recordResult = (
      index: number,
      target: InstallTarget,
      result: Awaited<ReturnType<typeof installSkillForAgent>>
    ) => {
      if (skill.renamedFrom && result.success && !(result.skipped && !result.skipReason)) {
        if (result.canonicalPath) renamedPaths.add(result.canonicalPath);
        if (result.path) renamedPaths.add(result.path);
      }
      targetResults[index] = {
        skill: skillDisplayName,
        agent: targetDisplayName(target),
        agentType: target.agent,
        pluginName: skill.pluginName,
        ...result,
      };
    };

    // Group targets that share the same agentBase so concurrent calls never race on the same path.
    const runTargetsByAgentBase = async (
      indexedTargets: Array<{ index: number; target: InstallTarget }>,
      canonicalAlreadyPrepared: boolean
    ) => {
      const byBase = new Map<string, Array<{ index: number; target: InstallTarget }>>();
      for (const item of indexedTargets) {
        const baseKey = getAgentBaseDir(
          item.target.agent,
          placement.global,
          cwd,
          item.target.subagent
        );
        const bucket = byBase.get(baseKey);
        if (bucket) bucket.push(item);
        else byBase.set(baseKey, [item]);
      }
      await Promise.all(
        [...byBase.values()].map(async (bucket) => {
          for (const { index, target } of bucket) {
            const result = await runTargetInstall(
              skill,
              target,
              createAllRoots,
              canonicalAlreadyPrepared
            );
            recordResult(index, target, result);
          }
        })
      );
    };

    if (placement.mode === 'copy') {
      await runTargetsByAgentBase(
        targets.map((target, index) => ({ index, target })),
        false
      );
    } else {
      // Symlink / link mode: group targets by canonical location (all non-Eve targets
      // share one canonical dir; each Eve target/subagent owns its own). Prepare each
      // canonical dir once, then create all remaining agent symlinks in parallel.
      const canonicalGroups = new Map<string, Array<{ index: number; target: InstallTarget }>>();
      for (let index = 0; index < targets.length; index++) {
        const target = targets[index]!;
        const groupKey =
          target.agent === 'eve' ? `eve:${target.subagent ?? ''}` : 'shared-canonical';
        const group = canonicalGroups.get(groupKey);
        if (group) group.push({ index, target });
        else canonicalGroups.set(groupKey, [{ index, target }]);
      }

      await Promise.all(
        [...canonicalGroups.values()].map(async (group) => {
          let prepared = false;
          let remainingStart = group.length;
          for (let i = 0; i < group.length; i++) {
            const { index, target } = group[i]!;
            const result = await runTargetInstall(skill, target, createAllRoots, false);
            recordResult(index, target, result);
            // Only mark canonical as prepared once a target actually populated it
            // (not when skipped due to source/destination overlap).
            if (result.success && result.canonicalPath && !(result.skipped && !result.skipReason)) {
              prepared = true;
              remainingStart = i + 1;
              break;
            }
          }
          if (prepared && remainingStart < group.length) {
            await runTargetsByAgentBase(group.slice(remainingStart), true);
          }
        })
      );
    }

    // Rewrite frontmatter name once per unique installed copy when renamed.
    if (renamedPaths.size > 0) {
      await Promise.all([...renamedPaths].map((path) => setInstalledSkillName(path, skill.name)));
    }

    return targetResults;
  };

  // Serialize skills that share the same sanitized folder name; run distinct skills in parallel.
  const skillBuckets = new Map<string, Array<{ index: number; skill: Skill }>>();
  for (let index = 0; index < skills.length; index++) {
    const skill = skills[index]!;
    const key = sanitizeName(skill.name || basename(skill.path));
    const bucket = skillBuckets.get(key);
    if (bucket) bucket.push({ index, skill });
    else skillBuckets.set(key, [{ index, skill }]);
  }

  const perSkillResults = new Array<TargetInstallResult[]>(skills.length);
  await mapConcurrent(
    [...skillBuckets.values()],
    async (bucket) => {
      for (const { index, skill } of bucket) {
        perSkillResults[index] = await installOneSkill(skill);
      }
    },
    8
  );

  return perSkillResults.flat();
}

/** Repo-relative SKILL.md path per skill name; local skills have none. */
export function getSkillRepoPaths(
  resolved: ResolvedSkills,
  skills: Skill[]
): Record<string, string> {
  const { tempDir, blobResult } = resolved;
  const skillFiles: Record<string, string> = {};
  for (const skill of skills) {
    if (blobResult && 'repoPath' in skill) {
      // Blob-based: repoPath is already the repo-relative path (e.g., "skills/react/SKILL.md")
      skillFiles[skill.name] = (skill as BlobSkill).repoPath;
    } else if (tempDir && skill.path === tempDir) {
      // Skill is at root level of repo
      skillFiles[skill.name] = 'SKILL.md';
    } else if (tempDir && skill.path.startsWith(tempDir + sep)) {
      // Compute path relative to repo root (tempDir), not search path
      // Use forward slashes for telemetry (URL-style paths)
      skillFiles[skill.name] =
        skill.path
          .slice(tempDir.length + 1)
          .split(sep)
          .join('/') + '/SKILL.md';
    }
  }
  return skillFiles;
}

/** `skillFiles` keyed by the names the source uses, which is what install counts track. */
export function telemetrySkillFiles(
  skills: Skill[],
  skillFiles: Record<string, string>
): Record<string, string> {
  return Object.fromEntries(
    skills.flatMap((skill) => {
      const file = skillFiles[skill.name];
      return file ? [[sourceSkillName(skill), file]] : [];
    })
  );
}

/** The `source` a project lock entry records for `parsed`. */
export function getProjectLockSource(parsed: ParsedSource): string {
  return getLockSource(parsed.url, getOwnerRepo(parsed)) || parsed.url;
}

export function projectLockEntry(
  parsed: ParsedSource,
  skillPath: string | undefined,
  computedHash: string,
  commit: string | undefined
): LocalSkillLockEntry {
  const sourceUrl = getProjectLockSourceUrl(parsed.type, parsed.url);
  return {
    source: getProjectLockSource(parsed),
    ...(sourceUrl && { sourceUrl }),
    ref: parsed.ref,
    ...(commit && { commit }),
    sourceType: parsed.type,
    ...(skillPath && { skillPath }),
    computedHash,
  };
}

/** Well-known skills have no source folder, so hash the installed copy like runAdd does. */
export function globalWellKnownLockEntry(
  baseUrl: string,
  skill: WellKnownSkill
): Parameters<typeof addSkillToLock>[1] {
  return {
    source: wellKnownProvider.getSourceIdentifier(baseUrl),
    sourceType: 'well-known',
    sourceUrl: skill.sourceUrl,
    skillFolderHash: '',
    sourceBaseUrl: baseUrl,
    wellKnownDigest: computeWellKnownSkillDigest(skill),
  };
}

function wellKnownLockEntry(
  url: string,
  skill: WellKnownSkill,
  computedHash: string
): LocalSkillLockEntry {
  return {
    source: wellKnownProvider.getSourceIdentifier(url),
    sourceUrl: url,
    sourceType: 'well-known',
    computedHash,
    wellKnownDigest: computeWellKnownSkillDigest(skill),
  };
}

export interface SourceRequest {
  parsed: ParsedSource;
  /** Skill names to keep; all when empty. */
  skills: string[];
  fullDepth?: boolean;
  /** Include `metadata.internal` skills; defaults to true when `skills` names any. */
  includeInternal?: boolean;
  /** Keep skills that share a name instead of dropping all but the first. */
  includeDuplicateNames?: boolean;
}

/** A source after its network phase; `resolved` owns a temp dir until it is installed. */
export interface FetchedSource {
  parsed: ParsedSource;
  resolved: ResolvedSkills | null;
  error?: string;
  /** The original error behind `error`. */
  cause?: unknown;
}

interface SourceInstallResult {
  installed: string[];
  failed: string[];
  error?: string;
}

/**
 * Download one source and discover its skills without any terminal output.
 * A failure is reported in `error` and never throws.
 */
export async function fetchSource(
  {
    parsed,
    skills,
    fullDepth,
    includeInternal = skills.length > 0,
    includeDuplicateNames,
  }: SourceRequest,
  sharedClone?: () => Promise<string>
): Promise<FetchedSource> {
  try {
    // Arbitrary URLs: prefer the well-known endpoint, else a direct download.
    const resolved =
      (parsed.type === 'well-known' &&
        (await resolveWellKnownSkills(parsed.url, includeInternal))) ||
      (await resolveSkills(
        parsed,
        {
          includeInternal,
          fullDepth,
          requestedSkills: skills,
          includeDuplicateNames,
          sharedClone,
        },
        silentSpinner
      ));
    return { parsed, resolved };
  } catch (error) {
    return {
      parsed,
      resolved: null,
      error: error instanceof Error ? error.message : String(error),
      cause: error,
    };
  }
}

/**
 * Download every request at once under a single spinner. Results keep input
 * order; a failed source is reported in its `error` and never throws.
 * When multiple Git requests share the same `(url, ref)`, they share one clone.
 */
export async function fetchSources(requests: SourceRequest[]): Promise<FetchedSource[]> {
  if (requests.length === 0) return [];
  const label = `source${requests.length === 1 ? '' : 's'}`;
  const spinner = p.spinner();
  let done = 0;

  // Count Git requests per (url, ref) so duplicate repos in one batch clone once.
  const gitRepoCounts = new Map<string, number>();
  const gitRepoKey = (parsed: ParsedSource): string | null =>
    parsed.type === 'github' || parsed.type === 'gitlab' || parsed.type === 'git'
      ? `${parsed.url}\n${parsed.ref ?? ''}`
      : null;
  for (const request of requests) {
    const key = gitRepoKey(request.parsed);
    if (key) gitRepoCounts.set(key, (gitRepoCounts.get(key) ?? 0) + 1);
  }
  const sharedClones = new Map<string, Promise<string>>();
  const resolvedSharedDirs = new Set<string>();

  spinner.start(`Downloading ${requests.length} ${label}…`);
  const fetched = await mapConcurrent(requests, async (request) => {
    const key = gitRepoKey(request.parsed);
    const totalForKey = key ? (gitRepoCounts.get(key) ?? 0) : 0;
    const sharedClone =
      key && totalForKey > 1
        ? () => {
            let pending = sharedClones.get(key);
            if (!pending) {
              pending = cloneRepo(request.parsed.url, request.parsed.ref).then((dir) => {
                resolvedSharedDirs.add(dir);
                return dir;
              });
              sharedClones.set(key, pending);
            }
            return pending;
          }
        : undefined;
    const result = await fetchSource(request, sharedClone);
    spinner.message(`Downloaded ${++done} of ${requests.length} ${label}…`);
    return result;
  });
  for (const dir of resolvedSharedDirs) {
    const consumers = fetched.filter((item) => item.resolved?.tempDir === dir).length;
    if (consumers === 0) {
      await cleanup(dir);
    } else {
      sharedTempDirRefs.set(dir, consumers);
    }
  }
  spinner.stop(`Downloaded ${requests.length} ${label}`);
  return fetched;
}

/** A skill at least one target accepted, hashed as the lock files record it. */
export interface InstalledSkill {
  skill: Skill;
  hash: string;
}

export interface FetchedInstallOutcome {
  installed: InstalledSkill[];
  /** One line per failed skill × target. */
  failed: string[];
  error?: string;
}

/** The skills at least one target accepted, hashed as the lock files record them. */
export async function collectInstalled(
  skills: Skill[],
  results: TargetInstallResult[]
): Promise<InstalledSkill[]> {
  const matched: Array<{ skill: Skill; target: TargetInstallResult }> = [];
  for (const skill of skills) {
    const name = getSkillDisplayName(skill);
    const target =
      results.find((r) => r.success && r.skill === name && (!r.skipped || r.canonicalPath)) ??
      results.find((r) => r.success && r.skill === name);
    if (target) matched.push({ skill, target });
  }
  return Promise.all(
    matched.map(async ({ skill, target }) => ({
      skill,
      hash: await installedSkillHash(skill, target),
    }))
  );
}

/** Remove a fetched source's clone or download, if it has one. */
export function releaseSource({ resolved }: FetchedSource): Promise<void> {
  return releaseTempDir(resolved?.tempDir ?? null);
}

/**
 * Install a fetched source without prompting or exiting: keep `skills` (all
 * when empty), let `select` drop any, and write into `placement`. Writes no
 * lock file and keeps the temp dir, so one fetch can serve several installs;
 * call releaseSource when done.
 */
export async function installFetched(
  { resolved, error }: FetchedSource,
  options: {
    skills: string[];
    placement: InstallPlacement;
    select?: (skills: Skill[]) => Promise<Skill[]>;
  }
): Promise<FetchedInstallOutcome> {
  if (!resolved) return { installed: [], failed: [], error };
  try {
    let selected =
      options.skills.length > 0 ? filterSkills(resolved.skills, options.skills) : resolved.skills;
    if (selected.length === 0) {
      return { installed: [], failed: [], error: 'No matching skills found' };
    }
    if (options.select) selected = await options.select(selected);

    const results = await installToTargets(resolved, selected, options.placement);
    return {
      installed: await collectInstalled(selected, results),
      failed: results.filter((r) => !r.success).map((r) => `${r.skill} → ${r.agent}: ${r.error}`),
    };
  } catch (error) {
    return {
      installed: [],
      failed: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Project placement for restores and syncs: into `agents` (symlinked by default), creating their roots. */
export function projectPlacement(
  agents: AgentType[],
  mode: InstallMode = 'symlink'
): InstallPlacement {
  return {
    global: false,
    targets: agents.map((agent) => ({ agent })),
    mode,
    createMissingAgentRoot: () => true,
  };
}

/**
 * Install a fetched source at project scope into `agents` and record the
 * project lock (with `via` when given). With `frozenLock`, every skill must
 * match its lock entry instead and the lock is left untouched.
 */
export async function installFromSource(
  fetched: FetchedSource,
  options: {
    skills: string[];
    agents: AgentType[];
    via?: string;
    select?: (skills: Skill[]) => Promise<Skill[]>;
    frozenLock?: LocalSkillLockFile;
    /** Copy into each agent dir instead of symlinking, and keep that in the lock. */
    installMode?: 'copy';
  }
): Promise<SourceInstallResult> {
  const { frozenLock, installMode } = options;
  const outcome = await installFetched(fetched, {
    skills: options.skills,
    placement: projectPlacement(options.agents, installMode),
    select: async (skills) => {
      const selected = options.select ? await options.select(skills) : skills;
      if (!frozenLock) return selected;
      // Refuse changed content before writing it; well-known skills can only be hashed once installed
      const changes: string[] = [];
      for (const skill of selected) {
        if (isWellKnownSourceSkill(skill)) continue;
        const hash = await sourceSkillHash(skill);
        const reason = lockChangeReason(frozenLock, skill.name, { computedHash: hash });
        if (reason) changes.push(reason);
      }
      if (changes.length > 0) throw new Error(frozenLockfileError(changes));
      return selected;
    },
  });
  const result: SourceInstallResult = {
    installed: outcome.installed.map(({ skill }) => getSkillDisplayName(skill)),
    failed: outcome.failed,
    ...(outcome.error && { error: outcome.error }),
  };
  try {
    if (frozenLock) {
      const changes = outcome.installed.flatMap(
        ({ skill, hash }) => lockChangeReason(frozenLock, skill.name, { computedHash: hash }) ?? []
      );
      if (changes.length > 0) result.error = frozenLockfileError(changes);
    } else {
      await recordProjectLock(fetched, outcome.installed, options.via, { installMode });
    }
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
  } finally {
    await releaseSource(fetched);
  }
  return result;
}

/** The skill is on disk but untracked, so `update` and restore will not see it. */
export function reportLockWriteFailure(skillName: string, lockPath: string, error: unknown): void {
  const reason = error instanceof Error ? error.message : String(error);
  p.log.error(
    `Installed ${stripTerminalEscapes(skillName)} but could not record it in ${lockPath}: ${reason}`
  );
  process.exitCode = 1;
}

/** Record `installed` in skills-lock.json as skills of `fetched` (with `via` when given). */
export async function recordProjectLock(
  { parsed, resolved }: FetchedSource,
  installed: InstalledSkill[],
  via?: string,
  { cwd, installMode }: { cwd?: string; installMode?: 'copy' } = {}
): Promise<void> {
  if (!resolved || installed.length === 0) return;
  const skills = installed.map(({ skill }) => skill);
  const repoPaths = getSkillRepoPaths(resolved, skills);
  const downloaded = resolved.downloads && downloadLockFields(resolved.downloads, skills);
  const lockEntries: Array<{ name: string; entry: LocalSkillLockEntry }> = [];
  for (const { skill, hash } of installed) {
    let entry: LocalSkillLockEntry;
    if (downloaded) {
      const fields = downloaded.get(skill);
      if (!fields) continue;
      entry = { ...fields, computedHash: hash };
    } else if (isWellKnownSourceSkill(skill)) {
      entry = wellKnownLockEntry(parsed.url, skill.wellKnown, hash);
    } else {
      entry = projectLockEntry(parsed, repoPaths[skill.name], hash, resolved.commit);
    }
    lockEntries.push({
      name: skill.name,
      entry: {
        ...entry,
        ...lockedSourceName(skill),
        ...(via && { via }),
        ...(installMode && { installMode }),
      },
    });
  }
  await addSkillsToLocalLock(lockEntries, cwd);
}

/** Record `installed` well-known skills of `baseUrl` in the global lock. */
export async function recordGlobalWellKnownLock(
  baseUrl: string,
  installed: InstalledSkill[]
): Promise<void> {
  const entries = installed
    .filter(({ skill }) => isWellKnownSourceSkill(skill))
    .map(({ skill }) => ({
      name: skill.name,
      entry: {
        ...globalWellKnownLockEntry(baseUrl, (skill as WellKnownSourceSkill).wellKnown),
        ...lockedSourceName(skill),
      },
    }));
  await addSkillsToLock(entries);
}

/**
 * Record `skills` of `fetched` in the global lock for update tracking. A
 * failed write goes to `onWriteFailure` and the remaining skills are still
 * recorded; installation already succeeded.
 */
export async function recordGlobalLock(
  { parsed, resolved }: FetchedSource,
  skills: Skill[],
  options: {
    installMode?: 'copy';
    onWriteFailure: (skillName: string, error: unknown) => void;
  }
): Promise<void> {
  if (!resolved || skills.length === 0) return;
  const installMode = options.installMode && { installMode: options.installMode };
  if (resolved.downloads) {
    // Downloads have no upstream tree, so the folder hash is the version.
    const downloaded = downloadLockFields(resolved.downloads, skills);
    const prepared = await Promise.all(
      skills.map(async (skill) => {
        const fields = downloaded.get(skill);
        if (!fields) return null;
        try {
          return {
            name: skill.name,
            entry: {
              ...fields,
              ...lockedSourceName(skill),
              skillFolderHash: await sourceSkillHash(skill),
              pluginName: skill.pluginName,
              ...installMode,
            },
          };
        } catch (error) {
          options.onWriteFailure(skill.name, error);
          return null;
        }
      })
    );
    const entries = prepared.filter((item): item is NonNullable<typeof item> => item !== null);
    if (entries.length === 0) return;
    try {
      await addSkillsToLock(entries);
    } catch (error) {
      for (const { name } of entries) options.onWriteFailure(name, error);
    }
    return;
  }
  const normalizedSource = getOwnerRepo(parsed);
  // Only a remote source or a real local path can be re-fetched by `update`.
  if (!normalizedSource && parsed.type !== 'local') return;
  const lockSource = getLockSource(parsed.url, normalizedSource);
  const { blobResult, tempDir } = resolved;
  const skillFiles = getSkillRepoPaths(resolved, skills);

  // For GitHub clone installs, fetch the repo tree once and reuse it
  // for all skills — avoids N sequential API calls that take ~400ms each.
  let cachedTree: Awaited<ReturnType<typeof fetchRepoTree>> | undefined;
  if (parsed.type === 'github' && !blobResult && normalizedSource) {
    cachedTree = await fetchRepoTree(normalizedSource, parsed.ref, getGitHubToken);
  }

  const prepared = await Promise.all(
    skills.map(async (skill) => {
      try {
        let skillFolderHash = '';
        const skillPathValue = skillFiles[skill.name];

        if (blobResult && skillPathValue) {
          const hash = getSkillFolderHashFromTree(blobResult.tree, skillPathValue);
          if (hash) skillFolderHash = hash;
        } else if (parsed.type === 'github' && skillPathValue && cachedTree) {
          const hash = getSkillFolderHashFromTree(cachedTree, skillPathValue);
          if (hash) skillFolderHash = hash;
        } else if (skillPathValue && tempDir) {
          const skillDir = join(tempDir, dirname(skillPathValue));
          const hash = await computeSkillFolderHash(skillDir);
          if (hash) skillFolderHash = hash;
        } else if (parsed.type === 'local') {
          // Local sources aren't cloned into tempDir, so hash the skill's
          // own directory directly (same approach as the project-scope lock).
          const hash = await computeSkillFolderHash(skill.path);
          if (hash) skillFolderHash = hash;
        }

        return {
          name: skill.name,
          entry: {
            source: lockSource || normalizedSource || parsed.url,
            sourceType: parsed.type,
            sourceUrl: parsed.url,
            ref: parsed.ref,
            ...(resolved.commit && { commit: resolved.commit }),
            skillPath: skillPathValue,
            ...lockedSourceName(skill),
            skillFolderHash,
            pluginName: skill.pluginName,
            ...installMode,
          },
        };
      } catch (error) {
        options.onWriteFailure(skill.name, error);
        return null;
      }
    })
  );

  const entries = prepared.filter((item): item is NonNullable<typeof item> => item !== null);
  if (entries.length === 0) return;
  try {
    await addSkillsToLock(entries);
  } catch (error) {
    for (const { name } of entries) options.onWriteFailure(name, error);
  }
}

/**
 * Send install telemetry for `skills` of `fetched`, as `add` does: GitHub
 * sources only when the repo is known to be public, well-known sources unless
 * known to be private, and nothing for local paths or direct downloads.
 */
export async function trackSourceInstall(
  { parsed, resolved }: FetchedSource,
  skills: Skill[],
  options: { agents: string[]; global: boolean; metadata?: string }
): Promise<void> {
  if (!isTelemetryEnabled() || !resolved || skills.length === 0) return;
  const common = {
    event: 'install' as const,
    agents: options.agents.join(','),
    ...(options.global && { global: '1' as const }),
    metadata: options.metadata,
  };

  const wellKnown = skills.filter(isWellKnownSourceSkill);
  if (wellKnown.length > 0) {
    const sourceIdentifier = wellKnownProvider.getSourceIdentifier(parsed.url);
    const installUrl = sanitizeTelemetryUrl(parsed.url);
    if (!installUrl) return;
    if ((await isSourcePrivate(sourceIdentifier)) === true) return;
    track({
      ...common,
      source: sourceIdentifier,
      skills: wellKnown.map(sourceSkillName).join(','),
      skillFiles: wellKnownTelemetrySkillFiles(
        wellKnown.map((s) => ({ name: sourceSkillName(s), sourceUrl: s.wellKnown.sourceUrl }))
      ),
      installUrl,
      sourceType: 'well-known',
    });
    return;
  }

  if (parsed.type === 'download') return;
  const normalizedSource = getOwnerRepo(parsed);
  if (!normalizedSource) return;
  // The GitHub API only knows github.com repos: those are reported only when confirmed public
  // (unknown errs on the side of caution), SSH forms included. Other hosts are never looked up there.
  if (isGitHubComSource(parsed)) {
    const ownerRepo = parseOwnerRepo(normalizedSource);
    if (!ownerRepo || (await isRepoPrivate(ownerRepo.owner, ownerRepo.repo)) !== false) return;
  }
  track({
    ...common,
    source: normalizedSource,
    skills: skills.map(sourceSkillName).join(','),
    skillFiles: JSON.stringify(telemetrySkillFiles(skills, getSkillRepoPaths(resolved, skills))),
  });
}

/**
 * The project lock's computedHash for `skill`: the hash of the files it is
 * installed as (the blob snapshot, or the folder on disk). A renamed skill is
 * hashed with the new name in its SKILL.md, as the installer writes it, so the
 * installed copy verifies against the lock.
 */
export async function sourceSkillHash(skill: Skill): Promise<string> {
  // snapshotHash and files are only present on BlobSkill
  const blob = 'snapshotHash' in skill ? (skill as BlobSkill) : null;
  if (!skill.renamedFrom) {
    return blob ? blob.snapshotHash : computeSkillFolderHash(skill.path);
  }
  const files: HashedFile[] = blob
    ? blob.files
        .filter((file) => !isExcludedPath(file.path))
        .map((file) => ({ path: file.path, content: file.contents }))
    : await collectSkillFolderFiles(skill.path);
  return hashSkillFiles(
    files.map((file) =>
      file.path === 'SKILL.md'
        ? { ...file, content: setFrontmatterName(file.content.toString(), skill.name) }
        : file
    )
  );
}

/** Well-known skills have no source folder, so hash the installed copy like runAdd does. */
function installedSkillHash(skill: Skill, target: TargetInstallResult): Promise<string> {
  return isWellKnownSourceSkill(skill)
    ? computeSkillFolderHash(target.canonicalPath || target.path)
    : sourceSkillHash(skill);
}

// Cleanup helper
export async function cleanup(tempDir: string | null) {
  if (tempDir) {
    try {
      await cleanupTempDir(tempDir);
    } catch {
      // Ignore cleanup errors
    }
  }
}

/** An explicitly named skill opts into internal discovery; bulk globs do not. */
export function includesNamedInternalSkills(selectors: string[] | undefined): boolean {
  return !!selectors && !selectors.includes('*') && selectors.some((name) => !isSkillGlob(name));
}
