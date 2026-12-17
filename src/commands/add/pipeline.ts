import { p, isQuiet, silentSpinner, diagnosticDetail } from '../../ui/prompts.ts';
import { pc } from '../../ui/color.ts';
import { readFile } from 'fs/promises';
import { sep, join, dirname, basename, relative, isAbsolute } from 'path';
import { getOwnerRepo, parseOwnerRepo, isRepoPrivate } from '../../sources/parser.ts';
import { stripTerminalEscapes } from '../../skills/sanitize.ts';
import type { Diagnostic } from 'nostics';
import { diagnostics, warn } from '../../diagnostics.ts';
import {
  cloneRepo,
  cleanupTempDir,
  getGitTreeHash,
  getHeadCommit,
  type SubmodulesPolicy,
} from '../../sources/git.ts';
import {
  discoverSkills,
  getSkillDisplayName,
  filterSkills,
  filterSkillsForAdd,
  isSkillGlob,
} from '../../skills/discovery.ts';
import { agents } from '../../agents/definitions.ts';
import {
  skillDependencies,
  rejectUnsupportedDependencies,
  resolveSameSourceDependencies,
  resolveDependencyGraph,
} from '../../skills/dependencies.ts';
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
import {
  addSkillToLock,
  addSkillsToLock,
  getGitHubToken,
  readSkillLock,
} from '../../lock/global.ts';
import {
  addSkillsToLocalLock,
  readLocalLock,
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
import { buildInstallTargets, targetDisplayName, type InstallTarget } from './targets.ts';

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

/** True if `owner/repo` is a private GitHub repo, false if public/non-GitHub, `null` if unknown. */
export async function isSourcePrivate(source: string): Promise<boolean | null> {
  const ownerRepo = parseOwnerRepo(source);
  if (!ownerRepo) {
    return false;
  }
  return isRepoPrivate(ownerRepo.owner, ownerRepo.repo, { fresh: true });
}

/** True for github.com sources (including SSH, `ssh.`/`www.`, and trailing-dot forms). */
export function isGitHubComSource(parsed: ParsedSource): boolean {
  if (parsed.type === 'github') return true;
  const host = parsed.url.match(/^git@([^:]+):/)?.[1] ?? parseUrl(parsed.url)?.hostname;
  const normalizedHost = host?.toLowerCase().replace(/\.+$/, '');
  return normalizedHost === 'github.com' || !!normalizedHost?.endsWith('.github.com');
}

const PRIVATE_IP_PATTERN = /^(?:0|10|127)\.|^169\.254\.|^172\.(?:1[6-9]|2\d|3[01])\.|^192\.168\./;

/** Origin+path URL safe for telemetry; `null` for userinfo, query strings, or local/private hosts. */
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

/** Telemetry map `{ name: sanitizedUrl }` for public well-known skills. */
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
  // Keep SSH URLs in lock files so restore does not rewrite them to HTTPS.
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
  tempDir: string | null;
  blobResult: BlobInstallResult | null;
  blobFallback?: BlobFallback;
  rootDir?: string;
  commit?: string;
  /** Unpacked direct-download roots paired with their refetch URLs. */
  downloads?: DownloadRoot[];
}

export function downloadSkillPath(
  rootDir: string,
  skillDir: string,
  skillMdFile = 'SKILL.md'
): string {
  const folder = relative(rootDir, skillDir).split(sep).join('/');
  return folder ? `${folder}/${skillMdFile}` : skillMdFile;
}

export interface DownloadLockFields {
  source: string;
  sourceUrl: string;
  sourceType: 'download';
  skillPath: string;
}

/** Reject download URLs with query strings or userinfo so committed locks never leak credentials. */
function isLockableDownloadUrl(rawUrl: string): boolean {
  const parsed = parseUrl(rawUrl);
  return !!parsed && !parsed.search && !parsed.username && !parsed.password;
}

function redactUrl(rawUrl: string): string {
  const parsed = parseUrl(rawUrl);
  return parsed ? `${parsed.origin}${parsed.pathname}` : rawUrl;
}

/** Build lock fields per downloaded skill, warning once per non-lockable URL. */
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

// Ref-counted temp dirs shared across one `fetchSources()` batch.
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

// Owners using skills.sh-hosted blob snapshots (self-hosted repos live in BLOB_ALLOWED_REPOS).
const BLOB_ALLOWED_OWNERS = ['vercel', 'vercel-labs', 'heygen-com', 'remotion-dev'];

/** Fetch `parsed` and discover skills; cleans up its temp dir on error. */
export async function resolveSkills(
  parsed: ParsedSource,
  options: {
    includeInternal: boolean;
    fullDepth?: boolean;
    requestedSkills?: string[];
    cliSkillPatterns?: boolean;
    reportRateLimit?: boolean;
    selectBlobSkills?: (candidates: Skill[]) => Skill[];
    includeDuplicateNames?: boolean;
    submodules?: SubmodulesPolicy;
    sharedClone?: () => Promise<string>;
  },
  spinner: Spinner
): Promise<ResolvedSkills> {
  const { includeInternal, selectBlobSkills } = options;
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
    const cloneOptions =
      parsed.subpath || options.submodules
        ? {
            ...(parsed.subpath && { subpath: parsed.subpath }),
            ...(options.submodules && { submodules: options.submodules }),
          }
        : undefined;
    tempDir = options.sharedClone
      ? await options.sharedClone()
      : cloneOptions
        ? await cloneRepo(parsed.url, parsed.ref, cloneOptions)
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
      const downloaded =
        (parsed.type === 'download' && (await downloadNotionUrl(parsed.url))) ||
        (await downloadSource(parsed.url));
      tempDir = downloaded.tempDir;
      downloads = [{ url: parsed.url, rootDir: downloaded.rootDir }];
      spinner.stop(`Downloaded ${downloaded.kind === 'skill-md' ? 'SKILL.md file' : 'archive'}`);
      skills = await discover(downloaded.rootDir, 'Discovering skills...');
    } else if (parsed.type === 'github' && !options.fullDepth) {
      // Try blob fast path for eligible GitHub repos/owners (skip with --full-depth).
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
            selectBlobSkills ||
            (options.cliSkillPatterns && parsed.skillFilter && isSkillGlob(parsed.skillFilter))
              ? undefined
              : parsed.skillFilter,
          selectSkills: selectBlobSkills
            ? (candidates) =>
                missingRequestedSkill(candidates) ? null : selectBlobSkills(candidates)
            : undefined,
          ref: parsed.ref,
          getToken: getGitHubToken,
          includeInternal,
          onFallback: (fallback) => {
            blobFallback = fallback;
          },
        });
      }

      if (blobResult && !selectBlobSkills && missingRequestedSkill(blobResult.skills)) {
        blobResult = null;
      }

      if (blobResult) {
        skills = blobResult.skills;
        commit = blobResult.commit;
        if (!selectBlobSkills)
          spinner.stop(`Found ${pc.green(skills.length)} skill${skills.length > 1 ? 's' : ''}`);
      } else {
        // Blob failed; fall back to git clone.
        if (blobFallback?.reason === 'rate-limited' && options.reportRateLimit) {
          const warning = pc.yellow(
            'GitHub API rate limit reached, falling back to git clone (slower)'
          );
          if (isQuiet()) p.log.warn(warning);
          else spinner.stop(warning);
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

export async function resolveSelectedDependencies(
  parsed: ParsedSource,
  resolved: ResolvedSkills,
  selected: Skill[],
  spinner: Spinner
): Promise<Skill[]> {
  const needsDependencies = selected.some((skill) => skillDependencies(skill).length > 0);
  if (!needsDependencies) return selected;
  if (parsed.type === 'download' || parsed.type === 'well-known') {
    rejectUnsupportedDependencies(selected, parsed.type);
  }
  if (resolved.blobResult) {
    spinner.start('Cloning repository for same-source dependencies…');
    resolved.tempDir = await cloneRepo(parsed.url, parsed.ref);
    resolved.rootDir = resolved.tempDir;
    resolved.commit = (await getHeadCommit(resolved.tempDir)) ?? undefined;
    const discovered = await discoverSkills(resolved.tempDir, parsed.subpath, {
      includeInternal: true,
      includeDuplicateNames: true,
      fullDepth: true,
    });
    selected = selected.map((root) => {
      const matches = discovered.filter((skill) => skill.name === root.name);
      if (matches.length !== 1)
        throw new Error(`${root.name}: missing or ambiguous skill in checkout`);
      return matches[0]!;
    });
    resolved.blobResult = null;
    spinner.stop('Repository cloned');
  }
  const expanded = await resolveSameSourceDependencies(
    selected,
    parsed.localPath ?? resolved.tempDir!
  );
  for (const skill of expanded) {
    if (!selected.some((root) => root.path === skill.path)) {
      const consumers = expanded.filter((s) => skillDependencies(s).includes(skill.name));
      p.log.info(
        `Adding dependency ${skill.name} (required by ${consumers.map((s) => s.name).join(', ')})`
      );
    }
  }
  return expanded;
}

type WellKnownSourceSkill = Skill & { wellKnown: WellKnownSkill };

function isWellKnownSourceSkill(skill: Skill): skill is WellKnownSourceSkill {
  return 'wellKnown' in skill;
}

/** Return `skill` renamed to `name`, preserving source name in `renamedFrom`. */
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

export function sourceSkillName(skill: Skill): string {
  return skill.renamedFrom ?? getSkillDisplayName(skill);
}

export function lockedSourceName(skill: Skill): { skillName?: string } {
  return skill.renamedFrom ? { skillName: skill.renamedFrom } : {};
}

/** Validate `--rename` as a safe folder name (lowercase, digits, `.`, `_`, `-`). */
export function validateRename(name: string, option = '--rename'): Diagnostic | null {
  if (name !== '' && sanitizeName(name) === name) return null;
  const expected = `a skill name of lowercase letters, digits, ".", "_" and "-" (e.g. ${sanitizeName(name)})`;
  return diagnostics.SKILLS_INVALID_OPTION_VALUE({ option, expected });
}

export function applyRename<T extends Skill>(skills: T[], name: string | undefined): T[] {
  if (name === undefined) return skills;
  if (skills.length !== 1) {
    throw diagnostics.SKILLS_RENAME_MULTIPLE_SKILLS({ count: skills.length });
  }
  return [renameSkill(skills[0]!, name)];
}

async function resolveWellKnownSkills(
  url: string,
  includeInternal: boolean,
  maxIndexBytes?: number
): Promise<ResolvedSkills | null> {
  const wellKnownSkills = await wellKnownProvider.fetchAllSkills(url, {
    includeInternal,
    maxIndexBytes,
  });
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
  agent: string;
  agentType: AgentType;
  subagent?: string;
  pluginName?: string;
};

export async function lockedSkillNames(global: boolean, cwd?: string): Promise<string[]> {
  const lock = global ? await readSkillLock() : await readLocalLock(cwd);

  return Object.keys(lock.skills);
}

export function checkInstallNames(names: string[], locked: string[]): void {
  const destinations = new Map<string, string>();

  for (const name of names) {
    const folder = sanitizeName(name);
    const first = destinations.get(folder);

    if (first !== undefined && first !== name) {
      throw diagnostics.SKILLS_INSTALL_NAME_COLLISION({ first, second: name, folder });
    }

    destinations.set(folder, name);
  }

  // An unrelated collision in an older lock must not block this install.
  for (const first of locked) {
    const folder = sanitizeName(first);
    const second = destinations.get(folder);

    if (second !== undefined && first !== second) {
      throw diagnostics.SKILLS_INSTALL_NAME_COLLISION({ first, second, folder });
    }
  }
}

export interface InstallPlacement {
  global: boolean;
  targets: InstallTarget[];
  mode: InstallMode;
  createMissingAgentRoot?: (agent: AgentType) => boolean;
  cwd?: string;
  skip?: (skill: Skill, target: InstallTarget) => boolean;
}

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
      subagent,
      createMissingAgentRoot: createAllRoots || createsRoot(agent),
      canonicalAlreadyPrepared,
    };
    if (isWellKnownSourceSkill(skill)) {
      return installWellKnownSkillForAgent(skill.wellKnown, agent, installOptions);
    }
    if (resolved.blobResult && 'files' in skill) {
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
    // Root-level skills copy the repo dir (excluding .git) so scripts/references/assets install too (#1603).
    return installSkillForAgent(skill, agent, installOptions);
  };

  const installOneSkill = async (skill: Skill): Promise<TargetInstallResult[]> => {
    const targets = placement.targets.filter((target) => !placement.skip?.(skill, target));
    if (targets.length === 0) return [];

    // In copy mode, create missing agent roots if every target would otherwise skip (#2058).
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
      // Skip without skipReason means source === dest; never rewrite user source.
      if (skill.renamedFrom && result.success && !(result.skipped && !result.skipReason)) {
        if (result.canonicalPath) renamedPaths.add(result.canonicalPath);
        if (result.path) renamedPaths.add(result.path);
      }
      targetResults[index] = {
        skill: skillDisplayName,
        agent: targetDisplayName(target),
        agentType: target.agent,
        ...(target.subagent !== undefined && { subagent: target.subagent }),
        pluginName: skill.pluginName,
        ...result,
      };
    };

    // Serialize targets sharing `agentBase` to avoid concurrent path races.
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
      // Prepare each canonical dir once, then link remaining agents in parallel.
      const canonicalGroups = new Map<string, Array<{ index: number; target: InstallTarget }>>();
      for (let index = 0; index < targets.length; index++) {
        const target = targets[index]!;
        const groupKey = agents[target.agent].ownsCanonicalDir
          ? `${target.agent}:${target.subagent ?? ''}`
          : 'shared-canonical';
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
            // Mark canonical prepared only after a target populated it (not on overlap skip).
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

    if (renamedPaths.size > 0) {
      await Promise.all([...renamedPaths].map((path) => setInstalledSkillName(path, skill.name)));
    }

    return targetResults;
  };

  // Serialize skills sharing a sanitized folder name; run distinct skills in parallel.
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

export function getSkillRepoPaths(
  resolved: ResolvedSkills,
  skills: Skill[]
): Record<string, string> {
  const { tempDir, blobResult } = resolved;
  const skillFiles: Record<string, string> = {};
  for (const skill of skills) {
    const skillMdFile = skill.skillMdFile ?? 'SKILL.md';
    if (blobResult && 'repoPath' in skill) {
      skillFiles[skill.name] = (skill as BlobSkill).repoPath;
    } else if (tempDir && skill.path === tempDir) {
      skillFiles[skill.name] = skillMdFile;
    } else if (tempDir && skill.path.startsWith(tempDir + sep)) {
      const relPath = skill.path
        .slice(tempDir.length + 1)
        .split(sep)
        .join('/');
      skillFiles[skill.name] = `${relPath}/${skillMdFile}`;
    }
  }
  return skillFiles;
}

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
  skills: string[];
  fullDepth?: boolean;
  includeInternal?: boolean;
  includeDuplicateNames?: boolean;
  submodules?: SubmodulesPolicy;
  maxIndexBytes?: number;
}

export interface FetchedSource {
  parsed: ParsedSource;
  resolved: ResolvedSkills | null;
  error?: string;
  cause?: unknown;
}

export interface PreparedSource {
  roots: Skill[];
  selected: Skill[];
}

/** Select the requested skills of a fetched source and close them over same-source dependencies. */
export async function prepareFetched(
  fetched: FetchedSource,
  skills: string[]
): Promise<PreparedSource> {
  const { parsed, resolved } = fetched;
  if (!resolved) throw new Error(fetched.error ?? 'Source could not be resolved');
  const roots = skills.length ? filterSkills(resolved.skills, skills) : resolved.skills;
  if (!roots.length) throw new Error('No matching skills found');
  const rootNames = new Set(roots.map((skill) => skill.name));
  const selected = await resolveSelectedDependencies(parsed, resolved, roots, silentSpinner);
  return { roots: selected.filter((skill) => rootNames.has(skill.name)), selected };
}

/** Successful subagent placements for lock recording (`''` = root; omitted for root-only). */
export function lockedSubagents(
  results: TargetInstallResult[],
  skillName: string
): { subagents?: string[] } {
  const subagents = [
    ...new Set(
      results
        .filter((r) => r.success && r.skill === skillName && agents[r.agentType].subagents)
        .map((r) => r.subagent ?? '')
    ),
  ];
  return subagents.some((s) => s !== '') ? { subagents } : {};
}

export interface InstalledSkill {
  skill: Skill;
  hash: string;
  subagents?: string[];
}

export interface FetchedInstallOutcome {
  installed: InstalledSkill[];
  failed: string[];
  error?: string;
}

export async function fetchSource(
  {
    parsed,
    skills,
    fullDepth,
    includeInternal = skills.length > 0,
    includeDuplicateNames,
    submodules,
    maxIndexBytes,
  }: SourceRequest,
  sharedClone?: () => Promise<string>,
  reportRateLimit = false
): Promise<FetchedSource> {
  try {
    const resolved =
      (parsed.type === 'well-known' &&
        (await resolveWellKnownSkills(parsed.url, includeInternal, maxIndexBytes))) ||
      (await resolveSkills(
        parsed,
        {
          includeInternal,
          fullDepth,
          requestedSkills: skills,
          includeDuplicateNames,
          submodules,
          sharedClone,
          reportRateLimit,
        },
        silentSpinner
      ));
    return { parsed, resolved };
  } catch (cause) {
    return { parsed, resolved: null, error: errorMessage(cause), cause };
  }
}

/** Fetch all requests in parallel (deduping shared Git `(url, ref)` clones); errors return in `error`. */
export async function fetchSources(requests: SourceRequest[]): Promise<FetchedSource[]> {
  if (requests.length === 0) return [];
  const label = `source${requests.length === 1 ? '' : 's'}`;
  const spinner = p.spinner();
  let done = 0;

  const gitRepoCounts = new Map<string, number>();
  const gitRepoKey = (request: SourceRequest): string | null =>
    request.parsed.type === 'github' ||
    request.parsed.type === 'gitlab' ||
    request.parsed.type === 'git'
      ? `${request.parsed.url}\n${request.parsed.ref ?? ''}\n${request.submodules ?? ''}`
      : null;

  for (const request of requests) {
    const key = gitRepoKey(request);
    if (key) gitRepoCounts.set(key, (gitRepoCounts.get(key) ?? 0) + 1);
  }

  const sharedClones = new Map<string, Promise<string>>();
  const resolvedSharedDirs = new Set<string>();

  spinner.start(`Downloading ${requests.length} ${label}…`);
  const fetched = await mapConcurrent(requests, async (request) => {
    const key = gitRepoKey(request);
    const totalForKey = key ? (gitRepoCounts.get(key) ?? 0) : 0;
    const sharedClone =
      key && totalForKey > 1
        ? () => {
            let pending = sharedClones.get(key);
            if (!pending) {
              const clonePromise = request.submodules
                ? cloneRepo(request.parsed.url, request.parsed.ref, {
                    submodules: request.submodules,
                  })
                : cloneRepo(request.parsed.url, request.parsed.ref);
              pending = clonePromise.then((dir) => {
                resolvedSharedDirs.add(dir);
                return dir;
              });
              sharedClones.set(key, pending);
            }
            return pending;
          }
        : undefined;
    const result = await fetchSource(request, sharedClone, true);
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

function installedSkillHash(skill: Skill, target: TargetInstallResult): Promise<string> {
  return isWellKnownSourceSkill(skill)
    ? computeSkillFolderHash(target.canonicalPath || target.path)
    : sourceSkillHash(skill);
}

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
      ...lockedSubagents(results, target.skill),
    }))
  );
}

export function releaseSource({ resolved }: FetchedSource): Promise<void> {
  return releaseTempDir(resolved?.tempDir ?? null);
}

/** Install a fetched source without lock writes or temp cleanup; call `releaseSource()` when done. */
export async function installFetched(
  { resolved, error }: FetchedSource,
  options: {
    skills: string[];
    placement: InstallPlacement;
    /** Skills already resolved with their dependencies; replaces the default selection. */
    prepared?: PreparedSource;
    select?: (skills: Skill[]) => Promise<Skill[]>;
  }
): Promise<FetchedInstallOutcome> {
  if (!resolved) return { installed: [], failed: [], error };
  try {
    const { prepared } = options;
    let selected =
      prepared?.selected ??
      (options.skills.length > 0 ? filterSkills(resolved.skills, options.skills) : resolved.skills);
    if (selected.length === 0) {
      return { installed: [], failed: [], error: 'No matching skills found' };
    }
    if (options.select) {
      selected = await options.select(selected);
      // A retained root must not regain a dependency removed by the filter.
      // shortcut: skipped once a skill is renamed (dependencies resolve by source name), upgrade if renamed dependencies need re-resolving.
      if (prepared && !selected.some((skill) => skill.renamedFrom)) {
        selected = resolveDependencyGraph(
          prepared.roots.filter((root) => selected.includes(root)),
          selected
        );
      }
    }
    const results = await installToTargets(resolved, selected, options.placement);
    const failed = results
      .filter((r) => !r.success)
      .map((r) => `${r.skill} → ${r.agent}: ${r.error}`);
    return { installed: await collectInstalled(selected, results), failed };
  } catch (err) {
    return { installed: [], failed: [], error: errorMessage(err) };
  }
}

export function projectPlacement(
  agents: AgentType[],
  mode: InstallMode = 'symlink',
  subagents?: string[]
): InstallPlacement {
  return {
    global: false,
    targets: buildInstallTargets(
      agents,
      subagents?.length ? subagents.map((s) => s || undefined) : [undefined]
    ),
    mode,
    createMissingAgentRoot: () => true,
  };
}

type ResolveVia = (installedName: string) => string | undefined;

/** Install fetched source at project scope and update lock (or verify without writing under `frozenLock`). */
export async function installFromSource(
  fetched: FetchedSource,
  options: {
    skills: string[];
    agents: AgentType[];
    prepared?: PreparedSource;
    subagents?: string[];
    resolveVia?: ResolveVia;
    select?: (skills: Skill[]) => Promise<Skill[]>;
    frozenLock?: LocalSkillLockFile;
    installMode?: 'copy';
  }
): Promise<{ installed: string[]; failed: string[]; error?: string }> {
  const { frozenLock, installMode } = options;
  let prepared = options.prepared;
  if (!prepared && fetched.resolved) {
    try {
      prepared = await prepareFetched(fetched, options.skills);
    } catch (error) {
      await releaseSource(fetched);
      return { installed: [], failed: [], error: errorMessage(error) };
    }
  }

  const select = async (skills: Skill[]): Promise<Skill[]> => {
    const selected = options.select ? await options.select(skills) : skills;
    if (!frozenLock) return selected;

    // Check frozen lock before writing; well-known skills hash after install.
    const changes: string[] = [];
    for (const skill of selected) {
      if (isWellKnownSourceSkill(skill)) continue;
      const computedHash = await sourceSkillHash(skill);
      const reason = lockChangeReason(frozenLock, skill.name, { computedHash });
      if (reason) changes.push(reason);
    }
    if (changes.length > 0) throw new Error(frozenLockfileError(changes));
    return selected;
  };

  const placement = projectPlacement(options.agents, installMode, options.subagents);
  const outcome = await installFetched(fetched, {
    skills: options.skills,
    prepared,
    placement,
    select,
  });
  const installedNames = outcome.installed.map(({ skill }) => getSkillDisplayName(skill));
  const result: { installed: string[]; failed: string[]; error?: string } = {
    installed: installedNames,
    failed: outcome.failed,
    ...(outcome.error && { error: outcome.error }),
  };

  try {
    if (frozenLock) {
      const changes = outcome.installed.flatMap(({ skill, hash }) => {
        const reason = lockChangeReason(frozenLock, skill.name, { computedHash: hash });
        return reason ? [reason] : [];
      });
      if (changes.length > 0) result.error = frozenLockfileError(changes);
    } else {
      // A restore limited to another agent must not erase the locked subagent targets.
      if (options.subagents?.length) {
        for (const item of outcome.installed) item.subagents = options.subagents;
      }
      await recordProjectLock(fetched, outcome.installed, options.resolveVia, { installMode });
    }
  } catch (error) {
    result.error = errorMessage(error);
  } finally {
    await releaseSource(fetched);
  }

  return result;
}

export type LockWriteFailureHandler = (skillName: string, error: unknown) => void;

export function reportLockWriteFailure(skillName: string, lockPath: string, error: unknown): void {
  p.log.error(
    `Installed ${stripTerminalEscapes(skillName)} but could not record it in ${lockPath}: ${errorMessage(error)}`
  );
  process.exitCode = 1;
}

export function createLockWriteFailureHandler(lockPath: string): LockWriteFailureHandler {
  return (skillName, error) => reportLockWriteFailure(skillName, lockPath, error);
}

export async function recordProjectLock(
  { parsed, resolved }: FetchedSource,
  installed: InstalledSkill[],
  resolveVia?: ResolveVia,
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

  for (const { skill, hash, subagents } of installed) {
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
    const via = resolveVia?.(skill.name);
    lockEntries.push({
      name: skill.name,
      entry: {
        ...entry,
        ...lockedSourceName(skill),
        ...(via && { via }),
        ...(subagents && { subagents }),
        ...(installMode && { installMode }),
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

/** Update global lock for `skills`; report write failures without failing the install. */
export async function recordGlobalLock(
  { parsed, resolved }: FetchedSource,
  skills: Skill[],
  options: {
    installMode?: 'copy';
    onWriteFailure: LockWriteFailureHandler;
  }
): Promise<void> {
  if (!resolved || skills.length === 0) return;
  const installMode = options.installMode && { installMode: options.installMode };

  if (resolved.downloads) {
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
  if (!normalizedSource && parsed.type !== 'local') return;
  const lockSource = getLockSource(parsed.url, normalizedSource);
  const { blobResult, tempDir } = resolved;
  const skillFiles = getSkillRepoPaths(resolved, skills);

  // Fetch GitHub repo tree once and reuse across all skills.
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
          // The parent GitHub tree contains gitlinks, not the skills inside them.
          skillFolderHash =
            getSkillFolderHashFromTree(cachedTree, skillPathValue) ??
            (tempDir ? await getGitTreeHash(tempDir, skillPathValue) : null) ??
            '';
        } else if (skillPathValue && tempDir) {
          const skillDir = join(tempDir, dirname(skillPathValue));
          const hash = await computeSkillFolderHash(skillDir);
          if (hash) skillFolderHash = hash;
        } else if (parsed.type === 'local') {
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

/** Send install telemetry for confirmed-public GitHub and public well-known sources only. */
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
  if (!resolved || skills.length === 0 || !isTelemetryEnabled()) return;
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

  // Report github.com repos only when confirmed public; skip GitHub API for other hosts.
  if (isGitHubComSource(parsed)) {
    const ownerRepo = parseOwnerRepo(source);
    if (!ownerRepo) return;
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

/** Compute project-lock `computedHash` for `skill` (including renamed `SKILL.md` frontmatter). */
export async function sourceSkillHash(skill: Skill, skillFileName?: string): Promise<string> {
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
  // Mirror findSkillMdFile(): rewrite one entrypoint; hash secondary case variants verbatim.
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

/** Named skills opt into internal discovery; globs do not. */
export function includesNamedInternalSkills(selectors: string[] | undefined): boolean {
  return !!selectors && !selectors.includes('*') && selectors.some((name) => !isSkillGlob(name));
}
