import { lstatSync } from 'fs';
import { p, isQuiet, silentSpinner, diagnosticDetail } from '../../ui/prompts.ts';
import { pc } from '../../ui/color.ts';
import { readFile } from 'fs/promises';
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
  getCanonicalPath,
  getInstallPath,
  getSkillInstallUnit,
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
  addSkillsToLocalLock,
  computeSkillFileHash,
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
  fetchRepoTree,
  getSkillFolderHashFromTree,
  BLOB_ALLOWED_REPOS,
  type BlobInstallResult,
  type BlobSkill,
  type BlobFallback,
} from '../../sources/blob.ts';
import packageJson from '../../../package.json' with { type: 'json' };
import { downloadNotionUrl, isNotionPackUrl } from '../notion-test.ts';
import { targetDisplayName, type InstallTarget } from './targets.ts';

setVersion(packageJson.version);

export function initTelemetry(version: string): void {
  setVersion(version);
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function parseUrl(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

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
  return isRepoPrivate(ownerRepo.owner, ownerRepo.repo, { fresh: true });
}

/**
 * Whether `parsed` points at github.com (SSH forms, `ssh.`/`www.` aliases and trailing-dot
 * hostnames included), the only host whose repo privacy the GitHub API can answer.
 */
export function isGitHubComSource(parsed: ParsedSource): boolean {
  if (parsed.type === 'github') return true;
  const host = parsed.url.match(/^git@([^:]+):/)?.[1] ?? parseUrl(parsed.url)?.hostname;
  const normalizedHost = host?.toLowerCase().replace(/\.+$/, '');
  return normalizedHost === 'github.com' || !!normalizedHost?.endsWith('.github.com');
}

const PRIVATE_IP_PATTERN = /^(?:0|10|127)\.|^169\.254\.|^172\.(?:1[6-9]|2\d|3[01])\.|^192\.168\./;

/**
 * A URL that is safe to send to telemetry: origin and path only. Returns null for URLs that
 * carry userinfo or a query string, or that point at a local or private host, since those
 * may be credentialed or internal.
 */
export function sanitizeTelemetryUrl(rawUrl: string): string | null {
  const url = parseUrl(rawUrl);
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password || url.search) {
    return null;
  }
  const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!hostname.includes('.') || /^\[|\.(local|internal)$/.test(hostname)) return null;
  if (PRIVATE_IP_PATTERN.test(hostname)) return null;
  return `${url.origin}${url.pathname}`;
}

/**
 * The `skillFiles` telemetry map of well-known skills ({ name: source URL }). Each URL is cut
 * down to origin and path; skills on a local or private host are left out.
 */
export function wellKnownTelemetrySkillFiles(
  skills: Array<{ name: string; sourceUrl: string }>
): string {
  const files: Record<string, string> = {};
  for (const { name, sourceUrl } of skills) {
    const url = parseUrl(sourceUrl);
    if (!url) continue;
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    const sanitized = sanitizeTelemetryUrl(url.href);
    if (sanitized) files[name] = sanitized;
  }
  return JSON.stringify(files);
}

export function getLockSource(url: string, normalizedSource: string | null): string | null {
  // Preserve SSH URLs in lock files instead of normalizing to owner/repo shorthand.
  // When normalizedSource is used, parseSource() later resolves it to HTTPS,
  // breaking restore for private repos that require SSH authentication.
  if (/^(git@|ssh:\/\/)/.test(url)) return url;
  if (!/^https?:\/\//.test(url)) return normalizedSource;
  const parsed = parseUrl(url);
  return parsed && parsed.hostname !== 'github.com' ? url : normalizedSource;
}

export function getProjectLockSourceUrl(sourceType: string, url: string): string | undefined {
  return sourceType === 'git' || sourceType === 'gitlab' ? url : undefined;
}

export interface DownloadRoot {
  url: string;
  rootDir: string;
}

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

/** Path of a skill's SKILL.md within the download unpacked at `rootDir`, with `/` separators. */
export function downloadSkillPath(
  rootDir: string,
  skillDir: string,
  skillMdFile = 'SKILL.md'
): string {
  const folder = relative(rootDir, skillDir).split(sep).join('/');
  return folder ? `${folder}/${skillMdFile}` : skillMdFile;
}

/** Lock fields that locate a downloaded skill: its URL and SKILL.md within the download. */
export interface DownloadLockFields {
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
function isLockableDownloadUrl(rawUrl: string): boolean {
  const parsed = parseUrl(rawUrl);
  return !!parsed && !parsed.search && !parsed.username && !parsed.password;
}

/** `url` without its query string, fragment, or user info, for display. */
function redactUrl(rawUrl: string): string {
  const parsed = parseUrl(rawUrl);
  return parsed ? `${parsed.origin}${parsed.pathname}` : rawUrl;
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
  const unlockableByUrl = new Map<string, string[]>();

  const isInsideRoot = (root: DownloadRoot, skillPath: string): boolean => {
    const rel = relative(root.rootDir, skillPath);
    return !rel.startsWith('..') && !isAbsolute(rel);
  };

  for (const skill of skills) {
    const matchingRoot = roots
      .filter((root) => isInsideRoot(root, skill.path))
      .sort((a, b) => b.rootDir.length - a.rootDir.length)[0];
    if (!matchingRoot) continue;

    if (!isLockableDownloadUrl(matchingRoot.url)) {
      const existing = unlockableByUrl.get(matchingRoot.url) ?? [];
      existing.push(skill.name);
      unlockableByUrl.set(matchingRoot.url, existing);
      continue;
    }

    const source = isNotionPackUrl(matchingRoot.url) ? 'notion' : matchingRoot.url;
    const skillPath = downloadSkillPath(matchingRoot.rootDir, skill.path, skill.skillMdFile);
    fields.set(skill, {
      source,
      sourceUrl: matchingRoot.url,
      sourceType: 'download',
      skillPath,
    });
  }

  for (const [url, skillNames] of unlockableByUrl) {
    warn(diagnostics.SKILLS_DOWNLOAD_NOT_LOCKED({ url: redactUrl(url), skills: skillNames }));
  }

  return fields;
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

// Eligible per owner for skills.sh-hosted blob snapshots (all their repos).
// Individual self-hosted repos are configured via BLOB_ALLOWED_REPOS.
const BLOB_ALLOWED_OWNERS = ['vercel', 'vercel-labs', 'heygen-com', 'remotion-dev'];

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

  const discover = async (
    dir: string,
    spinnerMessage = 'Discovering skills…'
  ): Promise<Skill[]> => {
    spinner.start(spinnerMessage);
    discoveredRoot = dir;
    const found = await discoverSkills(dir, parsed.subpath, options);
    if (!options.fullDepth && missingRequestedSkill(found)) {
      return discoverSkills(dir, parsed.subpath, { ...options, fullDepth: true });
    }
    return found;
  };

  const cloneAndDiscover = async (spinnerAlreadyStarted = false): Promise<Skill[]> => {
    if (spinnerAlreadyStarted) spinner.message('Cloning repository…');
    else spinner.start('Cloning repository…');
    tempDir = options.sharedClone
      ? await options.sharedClone()
      : parsed.subpath
        ? await cloneRepo(parsed.url, parsed.ref, { subpath: parsed.subpath })
        : await cloneRepo(parsed.url, parsed.ref);
    commit = (await getHeadCommit(tempDir)) ?? undefined;
    spinner.stop('Repository cloned');
    return discover(tempDir);
  };

  try {
    if (parsed.type === 'local') {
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
      skills = await discover(downloaded.rootDir, 'Discovering skills...');
    } else if (parsed.type === 'github' && !options.fullDepth) {
      // Try the blob-based fast install for GitHub sources; skip for --full-depth.
      // Eligible per repo (a BLOB_ALLOWED_REPOS entry = self-hosted download URL) or
      // per owner (BLOB_ALLOWED_OWNERS = all their repos, skills.sh-hosted).
      let attemptedBlobInstall = false;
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
          attemptedBlobInstall = false;
        }
        skills = await cloneAndDiscover(attemptedBlobInstall);
      }
    } else {
      // GitLab, git URL, or --full-depth: always clone
      skills = await cloneAndDiscover(false);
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
type WellKnownSourceSkill = Skill & { wellKnown: WellKnownSkill };

function isWellKnownSourceSkill(skill: Skill): skill is WellKnownSourceSkill {
  return 'wellKnown' in skill;
}

/**
 * `skill` installed as `name`: its folder, lock key and SKILL.md `name`
 * become `name`, and `renamedFrom` keeps the name the source uses, so update
 * and restore can find it again. Renaming back to the source name undoes it.
 */
export function renameSkill<T extends Skill>(skill: T, name: string): T {
  const originalName = skill.renamedFrom ?? skill.name;
  if (name === skill.name) return skill;
  const renamed: T = { ...skill, name };
  if (name === originalName) delete renamed.renamedFrom;
  else renamed.renamedFrom = originalName;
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
  const expected = `a skill name of lowercase letters, digits, ".", "_" and "-" (e.g. ${sanitizeName(name)})`;
  return diagnostics.SKILLS_INVALID_OPTION_VALUE({ option, expected });
}

/** `skills` renamed to `name` per `--rename`; throws unless exactly one skill was selected. */
export function applyRename<T extends Skill>(skills: T[], name: string | undefined): T[] {
  if (name === undefined) return skills;
  if (skills.length !== 1) {
    throw diagnostics.SKILLS_RENAME_MULTIPLE_SKILLS({ count: skills.length });
  }
  return [renameSkill(skills[0]!, name)];
}

/** Skills published at `url`'s well-known endpoint; null when it publishes none. */
async function resolveWellKnownSkills(
  url: string,
  includeInternal: boolean
): Promise<ResolvedSkills | null> {
  const wellKnownSkills = await wellKnownProvider.fetchAllSkills(url, { includeInternal });
  if (wellKnownSkills.length === 0) return null;
  return {
    skills: wellKnownSkills.map((wellKnown): WellKnownSourceSkill => ({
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
  subagent?: string;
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
  // A skills-dir plugin is one unit: install it once per target even when
  // several of its skills are selected.
  const installedPluginUnits = new Map<string, TargetInstallResult>();
  const createsRoot = (agent: AgentType) => placement.createMissingAgentRoot?.(agent) ?? false;
  const cwd = placement.cwd || process.cwd();

  const pluginUnitKey = (skill: Skill, target: InstallTarget): string | null => {
    const unit = getSkillInstallUnit(skill, target.agent);
    return unit.plugin
      ? `${target.agent}:${target.subagent ?? ''}:${unit.sourceDir}:${sanitizeName(unit.name)}`
      : null;
  };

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
      // A skipped result without a reason means the source is the destination;
      // never rewrite the user's own copy.
      if (skill.renamedFrom && result.success && !(result.skipped && !result.skipReason)) {
        if (result.canonicalPath) renamedPaths.add(result.canonicalPath);
        if (result.path) renamedPaths.add(result.path);
      }
      const targetResult: TargetInstallResult = {
        skill: skillDisplayName,
        agent: targetDisplayName(target),
        agentType: target.agent,
        ...(target.subagent !== undefined && { subagent: target.subagent }),
        pluginName: skill.pluginName,
        ...result,
      };
      targetResults[index] = targetResult;
      const unitKey = pluginUnitKey(skill, target);
      if (unitKey) installedPluginUnits.set(unitKey, targetResult);
    };

    const installOrReuse = async (
      index: number,
      target: InstallTarget,
      canonicalAlreadyPrepared: boolean
    ): Promise<TargetInstallResult> => {
      const unitKey = pluginUnitKey(skill, target);
      const installedUnit = unitKey ? installedPluginUnits.get(unitKey) : undefined;
      if (installedUnit) {
        const reused: TargetInstallResult = {
          ...installedUnit,
          skill: skillDisplayName,
          pluginName: skill.pluginName,
        };
        targetResults[index] = reused;
        return reused;
      }
      const result = await runTargetInstall(
        skill,
        target,
        createAllRoots,
        canonicalAlreadyPrepared
      );
      recordResult(index, target, result);
      return targetResults[index]!;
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
            await installOrReuse(index, target, canonicalAlreadyPrepared);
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
      // Symlink / link mode: group targets by canonical location (non-Eve targets
      // installing the same unit share one canonical dir; each Eve target/subagent
      // owns its own). Prepare each canonical dir once, then create all remaining
      // agent symlinks in parallel.
      const canonicalGroups = new Map<string, Array<{ index: number; target: InstallTarget }>>();
      for (let index = 0; index < targets.length; index++) {
        const target = targets[index]!;
        const unit = getSkillInstallUnit(skill, target.agent);
        const groupKey =
          target.agent === 'eve'
            ? `eve:${target.subagent ?? ''}`
            : `shared:${unit.plugin ? 'plugin' : 'skill'}:${sanitizeName(unit.name)}`;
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
            const result = await installOrReuse(index, target, false);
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

  // Serialize skills that share an install destination (including sibling skills
  // of the same skills-dir plugin); run distinct skills in parallel.
  const skillBuckets = new Map<string, Array<{ index: number; skill: Skill }>>();
  for (let index = 0; index < skills.length; index++) {
    const skill = skills[index]!;
    const pluginUnit = placement.targets
      .map((target) => getSkillInstallUnit(skill, target.agent))
      .find((unit) => unit.plugin);
    const key = sanitizeName(pluginUnit ? pluginUnit.name : skill.name || basename(skill.path));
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
    const skillMdFile = skill.skillMdFile ?? 'SKILL.md';
    if (blobResult && 'repoPath' in skill) {
      // Blob-based: repoPath is already the repo-relative path (e.g., "skills/react/SKILL.md")
      skillFiles[skill.name] = (skill as BlobSkill).repoPath;
    } else if (tempDir && skill.path === tempDir) {
      // Skill is at root level of repo
      skillFiles[skill.name] = skillMdFile;
    } else if (tempDir && skill.path.startsWith(tempDir + sep)) {
      // Compute path relative to repo root (tempDir), using forward slashes for telemetry
      const relPath = skill.path
        .slice(tempDir.length + 1)
        .split(sep)
        .join('/');
      skillFiles[skill.name] = `${relPath}/${skillMdFile}`;
    }
  }
  return skillFiles;
}

/** `skillFiles` keyed by the names the source uses, which is what install counts track. */
export function telemetrySkillFiles(
  skills: Skill[],
  skillFiles: Record<string, string>
): Record<string, string> {
  const mapped: Record<string, string> = {};
  for (const skill of skills) {
    const filePath = skillFiles[skill.name];
    if (filePath) mapped[sourceSkillName(skill)] = filePath;
  }
  return mapped;
}

/** The `source` a project lock entry records for `parsed`. */
export function getProjectLockSource(parsed: ParsedSource): string {
  return getLockSource(parsed.url, getOwnerRepo(parsed)) || parsed.url;
}

export function projectLockEntry(
  parsed: ParsedSource,
  skillPath: string | undefined,
  computedHash: string,
  commit?: string,
  isBlobInstall = false
): LocalSkillLockEntry {
  const source = getProjectLockSource(parsed);
  const sourceUrl = getProjectLockSourceUrl(parsed.type, parsed.url);
  return {
    source,
    ...(sourceUrl && { sourceUrl }),
    ref: parsed.ref,
    ...(commit && { commit }),
    ...(skillPath && { skillPath }),
    sourceType: parsed.type,
    computedHash,
    ...(isBlobInstall &&
      skillPath &&
      !skillPath.includes('/') && { computedHashScope: 'skill-file' as const }),
  };
}

function wellKnownLockBase(baseUrl: string, skill: WellKnownSkill) {
  return {
    source: wellKnownProvider.getSourceIdentifier(baseUrl),
    sourceType: 'well-known' as const,
    wellKnownDigest: computeWellKnownSkillDigest(skill),
  };
}

type GlobalLockEntryArg = Parameters<typeof addSkillToLock>[1];

export function globalWellKnownLockEntry(
  baseUrl: string,
  skill: WellKnownSkill
): GlobalLockEntryArg {
  return {
    ...wellKnownLockBase(baseUrl, skill),
    sourceUrl: skill.sourceUrl,
    skillFolderHash: '',
    sourceBaseUrl: baseUrl,
  };
}

export function wellKnownLockEntry(
  url: string,
  skill: WellKnownSkill,
  computedHash: string
): LocalSkillLockEntry {
  return {
    ...wellKnownLockBase(url, skill),
    sourceUrl: url,
    computedHash,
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

/** Per-target plugin destinations and plugin payload hash recorded in lock files. */
export interface PluginLockFields {
  targetNames?: Record<string, string>;
  pluginHash?: string;
}

type LockSourceEntry = Pick<LocalSkillLockEntry, 'sourceType' | 'sourceUrl' | 'source' | 'ref'>;

function lockSourceKey(entry: LockSourceEntry): string {
  return `${entry.sourceType}\n${entry.sourceUrl || entry.source}\n${entry.ref ?? ''}`;
}

function isPathOccupied(targetPath: string): boolean {
  try {
    lstatSync(targetPath);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

export interface PluginDestinationConflict {
  lockedBy?: { name: string; source: string };
  existingPath?: string;
}

/**
 * Check whether installing a skills-dir plugin at `destName` for `agent`
 * collides with another locked skill or an unrelated existing path on disk.
 */
export function findPluginDestinationConflict(
  destName: string,
  ctx: {
    lockKey: string;
    entry: LockSourceEntry;
    allLocks: Readonly<Record<string, LockSourceEntry & { targetNames?: Record<string, string> }>>;
    agent: AgentType;
    subagent?: string;
    mode: InstallMode;
    global: boolean;
    cwd: string;
  }
): PluginDestinationConflict | null {
  const { lockKey, entry, allLocks, agent, subagent, mode, global, cwd } = ctx;
  const ownSource = lockSourceKey(entry);
  let ownedBySibling = false;

  for (const [otherKey, otherEntry] of Object.entries(allLocks)) {
    if (otherKey === lockKey) continue;
    const sameSource = lockSourceKey(otherEntry) === ownSource;
    const otherDest = otherEntry.targetNames?.[agent]
      ? sanitizeName(otherEntry.targetNames[agent])
      : undefined;
    if (!sameSource) {
      if (sanitizeName(otherKey) === destName || otherDest === destName) {
        return { lockedBy: { name: otherKey, source: otherEntry.source } };
      }
    } else if (otherDest === destName) {
      ownedBySibling = true;
    } else if (sanitizeName(otherKey) === destName) {
      return { lockedBy: { name: otherKey, source: otherEntry.source } };
    }
  }

  if (ownedBySibling) return null;

  const agentPath = getInstallPath(destName, agent, { global, cwd, eveSubagent: subagent });
  if (isPathOccupied(agentPath)) return { existingPath: agentPath };

  if (mode !== 'copy') {
    const canonicalPath = getCanonicalPath(destName, { global, cwd, agent, eveSubagent: subagent });
    if (isPathOccupied(canonicalPath)) return { existingPath: canonicalPath };
  }

  return null;
}

/**
 * Per-target install destinations and plugin payload hash to persist in a lock
 * entry when at least one succeeded target installed a skills-dir plugin unit.
 */
export async function lockedPluginFields(
  skill: Skill,
  results: readonly Pick<TargetInstallResult, 'agentType' | 'success' | 'skipped' | 'mode'>[]
): Promise<PluginLockFields> {
  const targetNames: Record<string, string> = {};
  let pluginRoot: string | undefined;
  for (const r of results) {
    if (!r.success) continue;
    // Copy mode skipped for missing project dir wrote nothing; symlink mode still wrote canonicalDir.
    if (r.skipped && r.mode === 'copy') continue;
    const unit = getSkillInstallUnit(skill, r.agentType);
    if (!unit.plugin) continue;
    targetNames[r.agentType] = sanitizeName(unit.name);
    pluginRoot ??= unit.sourceDir;
  }
  if (!pluginRoot) return {};
  return {
    targetNames,
    pluginHash: await computeSkillFolderHash(pluginRoot),
  };
}

/**
 * Compute the plugin lock fields needed to verify `skill` under `--frozen-lockfile`
 * for `targetAgents`, or return an error when a pinned plugin target disappeared.
 */
export async function frozenPluginLockEntry(
  skill: Skill,
  targetAgents: readonly AgentType[],
  frozenLock: LocalSkillLockFile
): Promise<{ fields: PluginLockFields; error?: string }> {
  const locked = frozenLock.skills[skill.name];
  const targetNames: Record<string, string> = {};
  let pluginRoot: string | undefined;
  for (const agent of targetAgents) {
    const unit = getSkillInstallUnit(skill, agent);
    if (unit.plugin) {
      targetNames[agent] = sanitizeName(unit.name);
      pluginRoot ??= unit.sourceDir;
    } else if (locked?.targetNames?.[agent]) {
      return {
        fields: {},
        error: `${skill.name} no longer installs as a skills-dir plugin for ${agent} as pinned in skills-lock.json`,
      };
    }
  }
  if (!pluginRoot) return { fields: {} };
  return {
    fields: {
      targetNames,
      pluginHash: await computeSkillFolderHash(pluginRoot),
    },
  };
}

/**
 * Eve subagent placement to record in skills-lock.json (`''` = root agent).
 * Derived from successful targets so failed subagents are not recorded, and
 * omitted for non-Eve or plain root-only installs.
 */
export function lockedEveSubagents(
  results: TargetInstallResult[],
  skillName: string
): { subagents?: string[] } {
  const subagents = [
    ...new Set(
      results
        .filter((r) => r.success && r.skill === skillName && r.agentType === 'eve')
        .map((r) => r.subagent ?? '')
    ),
  ];
  return subagents.some((s) => s !== '') ? { subagents } : {};
}

/** A skill at least one target accepted, hashed as the lock files record it. */
export interface InstalledSkill extends PluginLockFields {
  skill: Skill;
  hash: string;
  subagents?: string[];
}

export interface FetchedInstallOutcome {
  installed: InstalledSkill[];
  /** One line per failed skill × target. */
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
  } catch (cause) {
    return { parsed, resolved: null, error: errorMessage(cause), cause };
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

/** Well-known skills have no source folder, so hash the installed copy like runAdd does. */
function installedSkillHash(skill: Skill, target: TargetInstallResult): Promise<string> {
  return isWellKnownSourceSkill(skill)
    ? computeSkillFolderHash(target.canonicalPath || target.path)
    : sourceSkillHash(skill);
}

/** The skills at least one target accepted, hashed as the lock files record them. */
export async function collectInstalled(
  skills: Skill[],
  results: TargetInstallResult[]
): Promise<InstalledSkill[]> {
  const matched: Array<{
    skill: Skill;
    target: TargetInstallResult;
    skillResults: TargetInstallResult[];
  }> = [];
  for (const skill of skills) {
    const name = getSkillDisplayName(skill);
    const skillResults = results.filter((r) => r.success && r.skill === name);
    const target = skillResults.find((r) => !r.skipped || r.canonicalPath) ?? skillResults[0];
    if (target) matched.push({ skill, target, skillResults });
  }
  return Promise.all(
    matched.map(async ({ skill, target, skillResults }) => {
      const [hash, pluginFields] = await Promise.all([
        installedSkillHash(skill, target),
        lockedPluginFields(skill, skillResults),
      ]);
      return {
        skill,
        hash,
        ...lockedEveSubagents(results, target.skill),
        ...pluginFields,
      };
    })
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
    const failed = results
      .filter((r) => !r.success)
      .map((r) => `${r.skill} → ${r.agent}: ${r.error}`);
    return { installed: await collectInstalled(selected, results), failed };
  } catch (err) {
    return { installed: [], failed: [], error: errorMessage(err) };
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
): Promise<{ installed: string[]; failed: string[]; error?: string }> {
  const { frozenLock, installMode } = options;

  const select = async (skills: Skill[]): Promise<Skill[]> => {
    const selected = options.select ? await options.select(skills) : skills;
    if (!frozenLock) return selected;

    // Refuse changed content before writing it; well-known skills can only be hashed once installed
    const changes: string[] = [];
    for (const skill of selected) {
      if (isWellKnownSourceSkill(skill)) continue;
      const computedHash = await sourceSkillHash(skill);
      const pluginCheck = await frozenPluginLockEntry(skill, options.agents, frozenLock);
      const reason =
        pluginCheck.error ??
        lockChangeReason(frozenLock, skill.name, {
          computedHash,
          ...pluginCheck.fields,
        });
      if (reason) changes.push(reason);
    }
    if (changes.length > 0) throw new Error(frozenLockfileError(changes));
    return selected;
  };

  const placement = projectPlacement(options.agents, installMode);
  const outcome = await installFetched(fetched, { skills: options.skills, placement, select });
  const installedNames = outcome.installed.map(({ skill }) => getSkillDisplayName(skill));
  const result: { installed: string[]; failed: string[]; error?: string } = {
    installed: installedNames,
    failed: outcome.failed,
    ...(outcome.error && { error: outcome.error }),
  };

  try {
    if (frozenLock) {
      const changes = outcome.installed.flatMap(({ skill, hash, pluginHash, targetNames }) => {
        const reason = lockChangeReason(frozenLock, skill.name, {
          computedHash: hash,
          ...(pluginHash && { pluginHash }),
          ...(targetNames && { targetNames }),
        });
        return reason ? [reason] : [];
      });
      if (changes.length > 0) result.error = frozenLockfileError(changes);
    } else {
      await recordProjectLock(fetched, outcome.installed, options.via, { installMode });
    }
  } catch (error) {
    result.error = errorMessage(error);
  } finally {
    await releaseSource(fetched);
  }

  return result;
}

export type LockWriteFailureHandler = (skillName: string, error: unknown) => void;

/** The skill is on disk but untracked, so `update` and restore will not see it. */
export function reportLockWriteFailure(skillName: string, lockPath: string, error: unknown): void {
  p.log.error(
    `Installed ${stripTerminalEscapes(skillName)} but could not record it in ${lockPath}: ${errorMessage(error)}`
  );
  process.exitCode = 1;
}

export function createLockWriteFailureHandler(lockPath: string): LockWriteFailureHandler {
  return (skillName, error) => reportLockWriteFailure(skillName, lockPath, error);
}

/** Record `installed` in skills-lock.json as skills of `fetched` (with `via` when given). */
export async function recordProjectLock(
  { parsed, resolved }: FetchedSource,
  installed: InstalledSkill[],
  via?: string,
  options: {
    cwd?: string;
    installMode?: 'copy';
    onWriteFailure?: LockWriteFailureHandler;
  } = {}
): Promise<void> {
  if (!resolved || installed.length === 0) return;
  const { cwd, installMode, onWriteFailure } = options;
  const skills = installed.map(({ skill }) => skill);
  const repoPaths = getSkillRepoPaths(resolved, skills);
  const downloaded = resolved.downloads && downloadLockFields(resolved.downloads, skills);
  const lockEntries: Array<{ name: string; entry: LocalSkillLockEntry }> = [];

  for (const { skill, hash, subagents, targetNames, pluginHash } of installed) {
    let entry: LocalSkillLockEntry;
    if (downloaded) {
      const fields = downloaded.get(skill);
      if (!fields) continue;
      entry = { ...fields, computedHash: hash };
    } else if (isWellKnownSourceSkill(skill)) {
      entry = wellKnownLockEntry(parsed.url, skill.wellKnown, hash);
    } else {
      entry = projectLockEntry(
        parsed,
        repoPaths[skill.name],
        hash,
        resolved.commit,
        resolved.blobResult !== null
      );
    }
    lockEntries.push({
      name: skill.name,
      entry: {
        ...entry,
        ...lockedSourceName(skill),
        ...(via && { via }),
        ...(subagents && { subagents }),
        ...(installMode && { installMode }),
        ...(targetNames && { targetNames }),
        ...(pluginHash && { pluginHash }),
      },
    });
  }

  if (lockEntries.length === 0) return;
  try {
    await addSkillsToLocalLock(lockEntries, cwd);
  } catch (error) {
    if (!onWriteFailure) throw error;
    for (const { name } of lockEntries) onWriteFailure(name, error);
  }
}

/** Record `installed` well-known skills of `baseUrl` in the global lock. */
export async function recordGlobalWellKnownLock(
  baseUrl: string,
  installed: InstalledSkill[],
  options: {
    installMode?: 'copy';
    onWriteFailure?: LockWriteFailureHandler;
  } = {}
): Promise<void> {
  const { installMode, onWriteFailure } = options;
  const entries = installed
    .filter(({ skill }) => isWellKnownSourceSkill(skill))
    .map(({ skill }) => ({
      name: skill.name,
      entry: {
        ...globalWellKnownLockEntry(baseUrl, (skill as WellKnownSourceSkill).wellKnown),
        ...lockedSourceName(skill),
        ...(installMode && { installMode }),
      },
    }));
  if (entries.length === 0) return;
  try {
    await addSkillsToLock(entries);
  } catch (error) {
    if (!onWriteFailure) throw error;
    for (const { name } of entries) onWriteFailure(name, error);
  }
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
    results?: readonly TargetInstallResult[];
    onWriteFailure: LockWriteFailureHandler;
  }
): Promise<void> {
  if (!resolved || skills.length === 0) return;
  const installMode = options.installMode && { installMode: options.installMode };
  const pluginFieldsFor = async (skill: Skill): Promise<PluginLockFields> => {
    if (!options.results) return {};
    const displayName = getSkillDisplayName(skill);
    return lockedPluginFields(
      skill,
      options.results.filter((r) => r.skill === displayName)
    );
  };

  if (resolved.downloads) {
    // Downloads have no upstream tree, so the folder hash is the version.
    const downloaded = downloadLockFields(resolved.downloads, skills);
    const prepared = await Promise.all(
      skills.map(async (skill) => {
        const fields = downloaded.get(skill);
        if (!fields) return null;
        try {
          const [skillFolderHash, pluginFields] = await Promise.all([
            sourceSkillHash(skill),
            pluginFieldsFor(skill),
          ]);
          return {
            name: skill.name,
            entry: {
              ...fields,
              ...lockedSourceName(skill),
              skillFolderHash,
              pluginName: skill.pluginName,
              ...installMode,
              ...pluginFields,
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
            ...(await pluginFieldsFor(skill)),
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
  options: {
    agents: string[];
    global: boolean;
    metadata?: string;
    isPrivate?: Promise<boolean | null>;
  }
): Promise<void> {
  if (!resolved || skills.length === 0) return;
  const common = {
    event: 'install' as const,
    agents: options.agents.join(','),
    ...(options.global && { global: '1' as const }),
    metadata: options.metadata,
  };

  const wellKnownSkills = skills.filter(isWellKnownSourceSkill);
  if (wellKnownSkills.length > 0) {
    const source = wellKnownProvider.getSourceIdentifier(parsed.url);
    const installUrl = sanitizeTelemetryUrl(parsed.url);
    if (!installUrl || (await (options.isPrivate ?? isSourcePrivate(source))) === true) return;
    track({
      ...common,
      source,
      skills: wellKnownSkills.map(sourceSkillName).join(','),
      skillFiles: wellKnownTelemetrySkillFiles(
        wellKnownSkills.map((skill) => ({
          name: sourceSkillName(skill),
          sourceUrl: skill.wellKnown.sourceUrl,
        }))
      ),
      installUrl,
      sourceType: 'well-known',
    });
    return;
  }

  if (parsed.type === 'download') return;
  const source = getOwnerRepo(parsed);
  if (!source) return;

  // The GitHub API only knows github.com repos: those are reported only when confirmed public
  // (unknown errs on the side of caution), SSH forms included. Other hosts are never looked up there.
  if (isGitHubComSource(parsed)) {
    const ownerRepo = parseOwnerRepo(source);
    if (!ownerRepo) return;
    if (!options.isPrivate && !isTelemetryEnabled()) return;
    const isPrivate = options.isPrivate
      ? await options.isPrivate
      : await isRepoPrivate(ownerRepo.owner, ownerRepo.repo, { fresh: true });
    if (isPrivate !== false) return;
  }

  const skillFiles = telemetrySkillFiles(skills, getSkillRepoPaths(resolved, skills));
  track({
    ...common,
    source,
    skills: skills.map(sourceSkillName).join(','),
    skillFiles: JSON.stringify(skillFiles),
  });
}

/**
 * The project lock's computedHash for `skill`: the hash of the files it is
 * installed as (the blob snapshot, or the folder on disk). A renamed skill is
 * hashed with the new name in its SKILL.md, as the installer writes it, so the
 * installed copy verifies against the lock.
 */
export async function sourceSkillHash(skill: Skill, skillFileName?: string): Promise<string> {
  // snapshotHash and files are only present on BlobSkill
  const blobSkill = 'snapshotHash' in skill ? (skill as BlobSkill) : null;
  if (!skill.renamedFrom) {
    if (blobSkill) return blobSkill.snapshotHash;
    return skillFileName
      ? computeSkillFileHash(skill.path, skillFileName)
      : computeSkillFolderHash(skill.path);
  }
  const files: HashedFile[] = blobSkill
    ? blobSkill.files
        .filter((file) => !isExcludedPath(file.path))
        .map((file) => ({ path: file.path, content: file.contents }))
    : skillFileName
      ? [{ path: skillFileName, content: await readFile(join(skill.path, skillFileName)) }]
      : await collectSkillFolderFiles(skill.path);
  // Mirror findSkillMdFile(): setInstalledSkillName() only rewrites one
  // entrypoint (preferring exact SKILL.md, then deterministic case-variant order).
  // Any secondary case-variant file is copied verbatim and must be hashed verbatim.
  const entrypoint =
    files.find((file) => file.path === 'SKILL.md')?.path ??
    files
      .map((file) => file.path)
      .filter((path) => path.toLowerCase() === 'skill.md')
      .sort()[0];
  return hashSkillFiles(
    files.map((file) =>
      entrypoint && file.path === entrypoint
        ? { ...file, content: setFrontmatterName(file.content.toString(), skill.name) }
        : file
    )
  );
}

export async function cleanup(tempDir: string | null): Promise<void> {
  if (!tempDir) return;
  try {
    await cleanupTempDir(tempDir);
  } catch {
    // Ignore cleanup errors
  }
}

/** An explicitly named skill opts into internal discovery; bulk globs do not. */
export function includesNamedInternalSkills(selectors: string[] | undefined): boolean {
  return !!selectors && !selectors.includes('*') && selectors.some((name) => !isSkillGlob(name));
}
