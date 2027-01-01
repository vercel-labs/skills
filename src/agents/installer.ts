import {
  mkdir,
  copyFile,
  access,
  readdir,
  symlink,
  lstat,
  rm,
  readlink,
  readFile,
  writeFile,
  stat,
  chmod,
  realpath,
} from 'fs/promises';
import { existsSync, type Dirent } from 'fs';
import { join, basename, normalize, resolve, sep, relative, dirname, extname } from 'path';
import { homedir, platform } from 'os';
import type { Skill, AgentType } from '../types.ts';
import type { WellKnownSkill } from '../sources/wellknown.ts';
import {
  agents,
  detectInstalledAgents,
  getAgentIds,
  getAgentSkillsDirMap,
  isUniversalAgent,
  readsCanonicalGlobally,
  supportsGlobalInstall,
} from './definitions.ts';
import { AGENTS_DIR, SKILLS_SUBDIR } from '../utils/constants.ts';
import { diagnostics, warn } from '../diagnostics.ts';
import { findSkillMdFile, parseSkillMd } from '../skills/discovery.ts';
import { isAllowedLinkTarget, isExcluded, isExcludedPath, linkRoot } from '../skills/hash.ts';
import { sanitizeMetadata, sanitizeName } from '../skills/sanitize.ts';

export { sanitizeName };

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

  // An unrelated collision in an older lock must not block the selected skills.
  for (const first of locked) {
    const folder = sanitizeName(first);
    const second = destinations.get(folder);

    if (second !== undefined && first !== second) {
      throw diagnostics.SKILLS_INSTALL_NAME_COLLISION({ first, second, folder });
    }
  }
}

/**
 * - `symlink`: copy into the canonical dir, symlink agent dirs to it
 * - `copy`: copy into each agent dir
 * - `link`: symlink the canonical dir to the skill's source, symlink agent dirs to it
 */
export type InstallMode = 'symlink' | 'copy' | 'link';

interface InstallOptions {
  global?: boolean;
  cwd?: string;
  mode?: InstallMode;
  subagent?: string;
  /** Create a missing agent-specific project root because the user selected this agent. */
  createMissingAgentRoot?: boolean;
  /** Internal: canonical directory was already prepared for this skill in the current install pass. */
  canonicalAlreadyPrepared?: boolean;
  /** Refresh an existing independent copy instead of replacing it with a link. */
  keepAgentCopy?: boolean;
}

interface InstallResult {
  success: boolean;
  path: string;
  canonicalPath?: string;
  mode: InstallMode;
  symlinkFailed?: boolean;
  skipped?: boolean;
  skipReason?: 'missing-agent-project-directory';
  error?: string;
}

export function isPathSafe(basePath: string, targetPath: string): boolean {
  const normalizedBase = normalize(resolve(basePath));
  const normalizedTarget = normalize(resolve(targetPath));

  return normalizedTarget.startsWith(normalizedBase + sep) || normalizedTarget === normalizedBase;
}

export function pathsOverlap(pathA: string, pathB: string): boolean {
  return isPathSafe(pathA, pathB) || isPathSafe(pathB, pathA);
}

/** Agents that load a folder containing `.claude-plugin/plugin.json` as a skills-dir plugin. */
const SKILLS_DIR_PLUGIN_AGENTS: ReadonlySet<AgentType> = new Set<AgentType>(['claude-code']);

export function isSkillsDirPluginAgent(agentType: AgentType): boolean {
  return SKILLS_DIR_PLUGIN_AGENTS.has(agentType);
}

export interface SkillInstallUnit {
  /** Directory to copy or link. */
  sourceDir: string;
  /** Directory name to install under. */
  name: string;
  /** True when the whole skills-dir plugin is the unit, not one skill folder. */
  plugin: boolean;
}

/**
 * The unit to install for `skill` on `agentType`.
 *
 * A skill inside a skills-dir plugin installs the whole plugin folder under the
 * plugin name, so `.claude-plugin/`, `hooks/` and sibling skills survive. Other
 * agents keep installing the skill folder itself.
 */
export function getSkillInstallUnit(skill: Skill, agentType: AgentType): SkillInstallUnit {
  const skillName = skill.name || basename(skill.path);
  // Explicit `--rename` installs the selected skill folder under the chosen name
  // instead of letting a plugin manifest override the destination.
  if (skill.renamedFrom) {
    return { sourceDir: skill.path, name: skillName, plugin: false };
  }

  const locked = skill.lockedTargets?.[agentType];
  if (locked === null) {
    return { sourceDir: skill.path, name: skillName, plugin: false };
  }

  const pluginName = locked?.trim() || skill.pluginName?.trim();
  if (skill.pluginRoot && pluginName && SKILLS_DIR_PLUGIN_AGENTS.has(agentType)) {
    return { sourceDir: skill.pluginRoot, name: pluginName, plugin: true };
  }

  return { sourceDir: skill.path, name: skillName, plugin: false };
}

export function shouldSkipProjectAgentDir(
  agentType: AgentType,
  isGlobal: boolean,
  cwd: string,
  createMissingAgentRoot: boolean
): boolean {
  const agentConfig = agents[agentType];
  if (
    isGlobal ||
    isUniversalAgent(agentType) ||
    createMissingAgentRoot ||
    agentConfig.createProjectSkillsDirByDefault
  ) {
    return false;
  }

  if (agentConfig.detectProject) {
    return !agentConfig.detectProject(cwd);
  }

  const agentRoot = agentConfig.skillsDir.split('/')[0]!;
  return !existsSync(join(cwd, agentRoot));
}

// Dirent.isDirectory() returns false for symlinks; follow to check target.
export async function isDirEntryOrSymlinkToDir(
  entry: { isDirectory(): boolean; isSymbolicLink(): boolean },
  entryPath: string
): Promise<boolean> {
  if (entry.isDirectory()) return true;
  if (!entry.isSymbolicLink()) return false;
  try {
    return (await stat(entryPath)).isDirectory();
  } catch {
    return false;
  }
}

export function getCanonicalSkillsDir(global: boolean, cwd?: string): string {
  const baseDir = global ? homedir() : cwd || process.cwd();
  return join(baseDir, AGENTS_DIR, SKILLS_SUBDIR);
}

/** Resolve an agent's skills root (canonical dir for universal agents, or project subagent dir). */
export function getAgentBaseDir(
  agentType: AgentType,
  global: boolean,
  cwd?: string,
  subagent?: string
): string {
  if (global ? readsCanonicalGlobally(agentType) : isUniversalAgent(agentType)) {
    return getCanonicalSkillsDir(global, cwd);
  }

  const agent = agents[agentType];

  // Subagents are project-scoped; ignore `global`.
  if (subagent && agent.subagents) {
    return agent.subagents.getSkillsDir(subagent, cwd);
  }

  const baseDir = global ? homedir() : cwd || process.cwd();

  if (global) {
    const globalDir = agent.globalSkillsDir;
    if (globalDir === undefined) {
      return join(baseDir, agent.skillsDir);
    }
    return globalDir;
  }

  return join(baseDir, agent.skillsDir);
}

/** Nested skill names when `path` is an agent category dir (e.g. Hermes `<category>/<skill>/SKILL.md`, #1723). Ignores symlinks and skills with a root SKILL.md. */
export async function findCategoryDirSkills(path: string): Promise<string[]> {
  const stats = await lstat(path).catch(() => undefined);
  if (!stats?.isDirectory() || existsSync(join(path, 'SKILL.md'))) return [];
  const entries = await readdir(path).catch(() => []);
  return entries.filter((name) => existsSync(join(path, name, 'SKILL.md')));
}

/** Guard against deleting an agent category dir containing unrelated skills. */
async function assertNotCategoryDir(path: string): Promise<void> {
  const skills = await findCategoryDirSkills(path);
  if (skills.length > 0) throw diagnostics.SKILLS_CATEGORY_DIR_CONFLICT({ path, skills });
}

/** Wipe and recreate `path` so stale files and self-referential symlinks (ELOOP) are cleared. */
async function cleanAndCreateDirectory(path: string): Promise<void> {
  await assertNotCategoryDir(path);
  try {
    await rm(path, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors - mkdir will fail if there's a real problem
  }
  await mkdir(path, { recursive: true });
}

/** Resolve symlinks in `path`'s parent while keeping its basename so relative symlinks do not break when parent dirs link to canonical dirs. */
export async function resolveParentSymlinks(path: string): Promise<string> {
  const resolved = resolve(path);
  const dir = dirname(resolved);
  const base = basename(resolved);
  try {
    const realDir = await realpath(dir);
    return join(realDir, base);
  } catch {
    return resolved;
  }
}

/** Inspect only the part of the path below its shared ancestor with the reference path. */
async function hasDirectorySymlink(path: string, referencePath: string): Promise<boolean> {
  let dir = resolve(path);
  while (!isPathSafe(dir, referencePath)) {
    if ((await lstat(dir)).isSymbolicLink()) return true;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return false;
}

/** An agent may link its skills directory, or one of its parents, to the shared directory. */
async function linksToCanonicalDir(agentDir: string, canonicalDir: string): Promise<boolean> {
  const canonical = await realpath(canonicalDir).catch(() => undefined);
  if (!canonical || (await realpath(agentDir)) !== canonical) return false;
  return hasDirectorySymlink(agentDir, canonicalDir);
}

/** Create a symlink; returns false when the caller should fall back to copy. */
async function createSymlink(target: string, linkPath: string): Promise<boolean> {
  try {
    const resolvedTarget = resolve(target);
    const resolvedLinkPath = resolve(linkPath);

    // Compare realpaths so we never delete canonicalDir when agentDir symlinks to it.
    const [realTarget, realLinkPath] = await Promise.all([
      realpath(resolvedTarget).catch(() => resolvedTarget),
      realpath(resolvedLinkPath).catch(() => resolvedLinkPath),
    ]);

    if (realTarget === realLinkPath) {
      return true;
    }

    // Check parent-resolved paths in case ~/.claude/skills symlinks to ~/.agents/skills.
    const [realTargetWithParents, realLinkPathWithParents] = await Promise.all([
      resolveParentSymlinks(target),
      resolveParentSymlinks(linkPath),
    ]);

    if (realTargetWithParents === realLinkPathWithParents) {
      return true;
    }

    let existingStats: Awaited<ReturnType<typeof lstat>> | undefined;
    try {
      existingStats = await lstat(linkPath);
    } catch (err: unknown) {
      // ELOOP = circular symlink, ENOENT = doesn't exist
      if (err && typeof err === 'object' && 'code' in err && err.code === 'ELOOP') {
        try {
          await rm(linkPath, { force: true });
        } catch {
          // If we can't remove it, symlink creation will fail and trigger copy fallback
        }
      }
    }

    if (existingStats) {
      // Let this throw past the catch below; copy fallback hits the same guard.
      if (existingStats.isDirectory()) {
        await assertNotCategoryDir(linkPath);
      }
      try {
        if (existingStats.isSymbolicLink()) {
          // Any link pointing at target returned above; remove stale or broken link.
          await rm(linkPath);
        } else {
          await rm(linkPath, { recursive: true });
        }
      } catch {
        // Continue to symlink creation
      }
    }

    const linkDir = dirname(linkPath);
    await mkdir(linkDir, { recursive: true });

    // Compute relative target from realpath(linkDir) in case linkDir itself is a symlink (e.g. dotfiles repo).
    const realLinkDir = await realpath(linkDir).catch(() => linkDir);
    const relativePath = relative(realLinkDir, target);
    const symlinkType = platform() === 'win32' ? 'junction' : undefined;
    const symlinkTarget = symlinkType === 'junction' ? resolvedTarget : relativePath;

    await symlink(symlinkTarget, linkPath, symlinkType);
    return true;
  } catch (error) {
    if (diagnostics.SKILLS_CATEGORY_DIR_CONFLICT.is(error)) throw error;
    return false;
  }
}

const UNSAFE_NAME_ERROR = 'Invalid skill name: potential path traversal detected';
const SOURCE_CONTAINS_TARGET_ERROR =
  'The skill source contains the install directory, so it cannot be copied there. Install it globally or from another directory.';

function installFailure(path: string, mode: InstallMode, error: unknown): InstallResult {
  const message =
    typeof error === 'string' ? error : error instanceof Error ? error.message : 'Unknown error';
  return { success: false, path, mode, error: message };
}

function globalUnsupported(agentType: AgentType, mode: InstallMode): InstallResult {
  return installFailure(
    '',
    mode,
    `${agents[agentType].displayName} does not support global skill installation`
  );
}

function resolveInstallTarget(rawName: string, agentType: AgentType, options: InstallOptions) {
  const isGlobal = options.global ?? false;
  const cwd = options.cwd || process.cwd();
  const installMode = options.mode ?? 'symlink';

  if (isGlobal && !supportsGlobalInstall(agentType)) {
    return globalUnsupported(agentType, installMode);
  }

  const skillName = sanitizeName(rawName);

  const agentBase = getAgentBaseDir(agentType, isGlobal, cwd, options.subagent);
  const agentDir = join(agentBase, skillName);

  const canonicalBase =
    agents[agentType].ownsCanonicalDir && installMode === 'symlink'
      ? agentBase
      : getCanonicalSkillsDir(isGlobal, cwd);
  const canonicalDir = join(canonicalBase, skillName);

  if (!isPathSafe(canonicalBase, canonicalDir) || !isPathSafe(agentBase, agentDir)) {
    return installFailure(agentDir, installMode, UNSAFE_NAME_ERROR);
  }

  return { isGlobal, cwd, installMode, canonicalDir, agentDir };
}

interface InstallSource {
  writeTo(dir: string): Promise<void>;
  /** Source dir on disk; omitted for in-memory (well-known, blob) skills. */
  path?: string;
}

async function installForAgent(
  name: string,
  source: InstallSource,
  agentType: AgentType,
  options: InstallOptions
): Promise<InstallResult> {
  const target = resolveInstallTarget(name, agentType, options);
  if ('success' in target) return target;
  const { isGlobal, cwd, installMode, canonicalDir, agentDir } = target;
  // In-memory skills report non-copy installs as symlink.
  const mode = source.path ? installMode : 'symlink';
  const canonical = { success: true, path: canonicalDir, canonicalPath: canonicalDir, mode };
  const skipped = { skipped: true, skipReason: 'missing-agent-project-directory' } as const;

  try {
    // A root skill cannot be copied into its own project (`skills add .`).
    const writeDir = installMode === 'copy' ? agentDir : canonicalDir;
    if (
      source.path &&
      resolve(source.path) !== resolve(writeDir) &&
      isPathSafe(source.path, writeDir)
    ) {
      return installFailure(writeDir, installMode, SOURCE_CONTAINS_TARGET_ERROR);
    }

    // Guard against wiping source when agentDir overlaps source (e.g. OpenClaw `skills/` with `skills add ./skills --all`).
    if (source.path && pathsOverlap(source.path, agentDir)) {
      return { success: true, path: agentDir, mode: installMode, skipped: true };
    }

    // Skip creating unused non-universal agent dirs in project installs.
    const skipAgentDir = shouldSkipProjectAgentDir(
      agentType,
      isGlobal,
      cwd,
      options.createMissingAgentRoot ?? false
    );

    if (installMode === 'copy') {
      if (skipAgentDir) return { success: true, path: agentDir, mode: 'copy', ...skipped };
      await source.writeTo(agentDir);
      return { success: true, path: agentDir, mode: 'copy' };
    }

    // Own-canonical agents write their canonical copy inside the agent project dir itself.
    if (agents[agentType].ownsCanonicalDir && installMode === 'symlink' && skipAgentDir) {
      return { success: true, path: agentDir, mode, ...skipped };
    }

    const sourceIsCanonical = !!source.path && resolve(source.path) === resolve(canonicalDir);
    if (source.path && !sourceIsCanonical && pathsOverlap(source.path, canonicalDir)) {
      return { ...canonical, skipped: true };
    }

    // Universal agents read the global canonical dir; skip duplicate agent symlinks.
    const readsCanonical = isGlobal && readsCanonicalGlobally(agentType);
    const skipCanonicalWrite = sourceIsCanonical || options.canonicalAlreadyPrepared === true;
    // Check all targets before writing so a category refusal leaves disk untouched (#1723).
    if (!skipCanonicalWrite) await assertNotCategoryDir(canonicalDir);
    if (!readsCanonical && !skipAgentDir) await assertNotCategoryDir(agentDir);

    if (!skipCanonicalWrite) {
      const linked =
        installMode === 'link' && !!source.path && (await createSymlink(source.path, canonicalDir));
      if (!linked) await source.writeTo(canonicalDir);
    }

    if (readsCanonical) return canonical;
    if (skipAgentDir) return { ...canonical, ...skipped };

    if (options.keepAgentCopy) {
      await source.writeTo(agentDir);
      return { ...canonical, path: agentDir };
    }
    if (await createSymlink(canonicalDir, agentDir)) return { ...canonical, path: agentDir };
    await source.writeTo(agentDir);
    return { ...canonical, path: agentDir, symlinkFailed: true };
  } catch (error) {
    return installFailure(agentDir, installMode, error);
  }
}

export function installSkillForAgent(
  skill: Skill,
  agentType: AgentType,
  options: InstallOptions = {}
): Promise<InstallResult> {
  const unit = getSkillInstallUnit(skill, agentType);
  return installForAgent(
    unit.name,
    {
      path: unit.sourceDir,
      writeTo: (dir) => replaceWithSkillCopy(unit.sourceDir, dir, agentType, !unit.plugin),
    },
    agentType,
    options
  );
}

/** Rewrite frontmatter `name` on an installed skill dir or Eve flat `<name>.md`. Skips symlinks so linked copies or sync sources stay untouched. */
export async function setInstalledSkillName(path: string, name: string): Promise<void> {
  const stats = await lstat(path).catch(() => null);
  if (!stats || stats.isSymbolicLink()) return;
  const file = stats.isDirectory() ? await findSkillMdFile(path) : path;
  if (!file) return;
  const fileStats = await lstat(file).catch(() => null);
  if (!fileStats?.isFile()) return;
  const [raw, { setFrontmatterName }] = await Promise.all([
    readFile(file, 'utf-8'),
    import('../skills/frontmatter.ts'),
  ]);
  const renamed = setFrontmatterName(raw, name);
  if (renamed !== raw) await writeFile(file, renamed, 'utf-8');
}

/** Classify a symlink under `root` (realpath of `linkRoot()`): `copy`, `broken`, or `outside` (escapes root or enters `.git`). */
async function symlinkVerdict(
  root: string,
  linkPath: string
): Promise<'copy' | 'broken' | 'outside'> {
  let realTarget: string;
  try {
    realTarget = await realpath(linkPath);
  } catch {
    return 'broken';
  }
  return isAllowedLinkTarget(root, realTarget) ? 'copy' : 'outside';
}

const SKIPPED_SYMLINK = {
  broken: diagnostics.SKILLS_BROKEN_SYMLINK,
  outside: diagnostics.SKILLS_SYMLINK_OUTSIDE_SKILL,
};

/** Reject skills whose SKILL.md symlink escapes `linkRoot()` and would install an empty folder. */
async function assertSkillMdCopyable(skillDir: string): Promise<void> {
  const notCopyable = (reason: string) => diagnostics.SKILLS_SKILL_MD_NOT_COPYABLE({ reason });
  let skillMd = join(skillDir, 'SKILL.md');
  try {
    const entries = await readdir(skillDir);
    const match =
      entries.find((name) => name === 'SKILL.md') ??
      entries.filter((name) => name.toLowerCase() === 'skill.md').sort()[0];
    if (match) skillMd = join(skillDir, match);
  } catch {
    // Let lstat below report missing SKILL.md.
  }
  const entry = await lstat(skillMd).catch(() => null);
  if (!entry) throw notCopyable('SKILL.md is missing');
  if (!entry.isSymbolicLink()) return;
  switch (await symlinkVerdict(await linkRoot(skillDir), skillMd)) {
    case 'broken':
      throw notCopyable('SKILL.md is a broken symlink');
    case 'outside':
      throw notCopyable(
        `SKILL.md is a symlink to ${sanitizeMetadata(await readlink(skillMd))} outside the skill directory`
      );
  }
}

/**
 * Replace `dest` with a copy of the skill at `src`, leaving `dest` alone when
 * the copy would have no SKILL.md. Skills-dir plugins have no root SKILL.md.
 */
async function replaceWithSkillCopy(
  src: string,
  dest: string,
  agentType?: AgentType,
  requireSkillMd = true
): Promise<void> {
  if (requireSkillMd) await assertSkillMdCopyable(src);
  await cleanAndCreateDirectory(dest);
  await copyDirectory(src, dest, agentType);
}

/**
 * Copy a skill directory, dereferencing safe in-root symlinks so installs survive temp clone cleanup.
 * Checks every entry against `linkRoot()` and `.git` (walking dir symlinks instead of recursive `cp`)
 * to block host-file exfiltration and symlink cycles. Archive installs reject all symlinks.
 */
export async function copyDirectory(
  src: string,
  dest: string,
  agentType?: AgentType,
  // Internal recursion state: realpaths of linkRoot(), src, and active ancestors (cycle guard).
  ctx?: { root: string; realSrc?: string; ancestors: ReadonlySet<string> }
): Promise<void> {
  const realSrc = ctx?.realSrc ?? (await realpath(src));
  const root = ctx?.root ?? (await linkRoot(src));
  if (ctx?.ancestors.has(realSrc)) {
    warn(diagnostics.SKILLS_SYMLINK_CYCLE({ path: src }));
    return;
  }
  const ancestors = new Set(ctx?.ancestors);
  ancestors.add(realSrc);

  await mkdir(dest, { recursive: true });
  const entries = await readdir(src, { withFileTypes: true });

  await Promise.all(
    entries
      .filter((entry) => !isExcluded(entry.name, entry.isDirectory()))
      .map(async (entry) => {
        const srcPath = join(src, entry.name);
        const destPath = join(dest, entry.name);
        let isDirectory = entry.isDirectory();
        let childRealSrc: string | undefined;

        if (entry.isSymbolicLink()) {
          const verdict = await symlinkVerdict(root, srcPath);
          if (verdict !== 'copy') {
            warn(SKIPPED_SYMLINK[verdict]({ path: srcPath }));
            return;
          }
          isDirectory = (await stat(srcPath)).isDirectory();
          if (isDirectory && isExcluded(entry.name, true)) return;
        } else if (isDirectory) {
          childRealSrc = join(realSrc, entry.name);
        }

        if (isDirectory) {
          await copyDirectory(srcPath, destPath, agentType, {
            root,
            realSrc: childRealSrc,
            ancestors,
          });
          return;
        }

        const transformSkillMd = agentType ? agents[agentType].transformSkillMd : undefined;
        if (transformSkillMd && entry.name.toLowerCase() === 'skill.md') {
          await writeFile(destPath, await transformSkillMd(await readFile(srcPath, 'utf-8')));
          return;
        }

        // copyFile dereferences validated symlinks without fs.cp setup overhead.
        const [sourceStats] = await Promise.all([stat(srcPath), copyFile(srcPath, destPath)]);
        await chmod(destPath, sourceStats.mode & 0o777);
      })
  );
}

function isPackagedSkill(files: Array<{ path: string; contents?: string }>): boolean {
  return files.some((file) => basename(file.path).toLowerCase() === 'skill.md');
}

function toFlatSkillFileName(installName: string): string {
  return `${sanitizeName(installName)}.md`;
}

async function getFlatSkillMarkdown(
  files: Array<{ path: string; contents: string }>,
  transformSkillMd?: (content: string) => Promise<string>
): Promise<string> {
  const skillFile = files.find((file) => basename(file.path).toLowerCase() === 'skill.md');
  const raw =
    skillFile?.contents ??
    files.find((file) => extname(file.path).toLowerCase() === '.md')?.contents;
  if (raw === undefined) return '';
  return transformSkillMd ? transformSkillMd(raw) : raw;
}

export async function isSkillInstalled(
  skillName: string,
  agentType: AgentType,
  options: { global?: boolean; cwd?: string; subagent?: string } = {}
): Promise<boolean> {
  const sanitized = sanitizeName(skillName);

  if (options.global && !supportsGlobalInstall(agentType)) {
    return false;
  }

  const targetBase = getAgentBaseDir(
    agentType,
    options.global ?? false,
    options.cwd,
    options.subagent
  );

  const skillDir = join(targetBase, sanitized);

  if (!isPathSafe(targetBase, skillDir)) {
    return false;
  }

  try {
    await access(skillDir);
    return true;
  } catch {
    return false;
  }
}

export function getInstallPath(
  skillName: string,
  agentType: AgentType,
  options: { global?: boolean; cwd?: string; subagent?: string } = {}
): string {
  const sanitized = sanitizeName(skillName);

  const targetBase = getAgentBaseDir(
    agentType,
    options.global ?? false,
    options.cwd,
    options.subagent
  );
  const installPath = join(targetBase, sanitized);

  if (!isPathSafe(targetBase, installPath)) {
    throw diagnostics.SKILLS_UNSAFE_SKILL_NAME();
  }

  return installPath;
}

export function getCanonicalPath(
  skillName: string,
  options: { global?: boolean; cwd?: string; agent?: AgentType; subagent?: string } = {}
): string {
  const sanitized = sanitizeName(skillName);
  const canonicalBase =
    options.agent && agents[options.agent].ownsCanonicalDir
      ? getAgentBaseDir(options.agent, options.global ?? false, options.cwd, options.subagent)
      : getCanonicalSkillsDir(options.global ?? false, options.cwd);
  const canonicalPath = join(canonicalBase, sanitized);

  if (!isPathSafe(canonicalBase, canonicalPath)) {
    throw diagnostics.SKILLS_UNSAFE_SKILL_NAME();
  }

  return canonicalPath;
}

type SkillFile = readonly [path: string, content: string | Uint8Array];

/** Write in-memory skill files into `targetDir`, skipping escaping paths. */
export async function writeSkillFiles(
  targetDir: string,
  files: Iterable<SkillFile>,
  agentType: AgentType,
  executables?: ReadonlySet<string>
): Promise<void> {
  const safeFiles: Array<{
    filePath: string;
    fullPath: string;
    parentDir: string;
    content: string | Uint8Array;
  }> = [];
  const parentDirs = new Set<string>();
  for (const [filePath, content] of files) {
    const fullPath = join(targetDir, filePath);
    if (!isPathSafe(targetDir, fullPath)) continue;
    const parentDir = dirname(fullPath);
    if (parentDir !== targetDir) parentDirs.add(parentDir);
    safeFiles.push({ filePath, fullPath, parentDir, content });
  }

  if (parentDirs.size > 0) {
    await Promise.all([...parentDirs].map((dir) => mkdir(dir, { recursive: true })));
  }

  const transformSkillMd = agents[agentType].transformSkillMd;
  await Promise.all(
    safeFiles.map(async ({ filePath, fullPath, content }) => {
      const shouldTransform =
        transformSkillMd !== undefined &&
        typeof content === 'string' &&
        basename(filePath).toLowerCase() === 'skill.md';
      await writeFile(fullPath, shouldTransform ? await transformSkillMd(content) : content, {
        mode: executables?.has(filePath) ? 0o755 : undefined,
      });
    })
  );
}

function installFilesForAgent(
  installName: string,
  files: () => Iterable<SkillFile>,
  executables: ReadonlySet<string> | undefined,
  agentType: AgentType,
  options: InstallOptions
): Promise<InstallResult> {
  const writeTo = async (dir: string) => {
    await cleanAndCreateDirectory(dir);
    await writeSkillFiles(dir, files(), agentType, executables);
  };
  return installForAgent(installName, { writeTo }, agentType, options);
}

export function installWellKnownSkillForAgent(
  skill: WellKnownSkill,
  agentType: AgentType,
  options: InstallOptions = {}
): Promise<InstallResult> {
  return installFilesForAgent(
    skill.installName,
    () => skill.files,
    skill.executables,
    agentType,
    options
  );
}

export async function installBlobSkillForAgent(
  skill: {
    installName: string;
    files: Array<{ path: string; contents: string }>;
    executables?: ReadonlySet<string>;
  },
  agentType: AgentType,
  options: InstallOptions = {}
): Promise<InstallResult> {
  const agent = agents[agentType];
  if (agent.supportsFlatMarkdownSkill && !isPackagedSkill(skill.files)) {
    const installMode = options.mode ?? 'symlink';
    const isGlobal = options.global ?? false;
    if (isGlobal && agent.globalSkillsDir === undefined) {
      return globalUnsupported(agentType, installMode);
    }
    const agentBase = getAgentBaseDir(
      agentType,
      isGlobal,
      options.cwd || process.cwd(),
      options.subagent
    );
    const flatSkillPath = join(agentBase, toFlatSkillFileName(skill.installName));
    if (!isPathSafe(agentBase, flatSkillPath)) {
      return installFailure(flatSkillPath, installMode, UNSAFE_NAME_ERROR);
    }

    try {
      await mkdir(agentBase, { recursive: true });
      await rm(flatSkillPath, { recursive: true, force: true });
      await writeFile(
        flatSkillPath,
        await getFlatSkillMarkdown(skill.files, agent.transformSkillMd),
        'utf-8'
      );
      return { success: true, path: flatSkillPath, mode: 'copy' };
    } catch (error) {
      return installFailure(flatSkillPath, installMode, error);
    }
  }

  return installFilesForAgent(
    skill.installName,
    () =>
      skill.files
        .filter((file) => !isExcludedPath(file.path))
        .map((file) => [file.path, file.contents] as const),
    skill.executables,
    agentType,
    options
  );
}

export interface InstalledSkill {
  name: string;
  description: string;
  path: string;
  canonicalPath: string;
  scope: 'project' | 'global';
  agents: AgentType[];
  metadata?: Record<string, unknown>;
  targets?: Array<{
    agent: AgentType;
    path: string;
    mode: 'symlink' | 'copy';
    canonicalPath?: string;
  }>;
}

export async function listInstalledSkills(
  options: {
    global?: boolean;
    cwd?: string;
    agentFilter?: AgentType[];
    /** Observe candidate directories, including installed copies with a missing or invalid SKILL.md. */
    onSkillDirectory?: (path: string, name?: string) => void;
    includeDetails?: boolean;
  } = {}
): Promise<InstalledSkill[]> {
  const cwd = options.cwd || process.cwd();
  const skillsMap: Map<string, InstalledSkill> = new Map();
  const scopes: Array<{ global: boolean; path: string; agentTypes?: AgentType[] }> = [];
  const scopeMap = new Map<string, { global: boolean; path: string; agentTypes?: AgentType[] }>();

  function addScope(scope: { global: boolean; path: string; agentTypes?: AgentType[] }): void {
    const key = `${scope.global ? 'g' : 'p'}:${scope.path}`;
    scopes.push(scope);
    scopeMap.set(key, scope);
  }

  function addAgentDir(
    global: boolean,
    path: string,
    agent: AgentType,
    onlyIfPresent = false
  ): void {
    const key = `${global ? 'g' : 'p'}:${path}`;
    const existing = scopeMap.get(key);
    if (existing) {
      if (options.includeDetails || !onlyIfPresent) existing.agentTypes?.push(agent);
    } else if (!onlyIfPresent || existsSync(path)) {
      addScope({ global, path, agentTypes: [agent] });
    }
  }

  const realpathCache = new Map<string, Promise<string | undefined>>();
  function cachedRealpath(path: string): Promise<string | undefined> {
    let pending = realpathCache.get(path);
    if (!pending) {
      pending = realpath(path).catch(() => undefined);
      realpathCache.set(path, pending);
    }
    return pending;
  }

  async function recordSkill(
    skill: Skill,
    path: string,
    scope: InstalledSkill['scope'],
    installedAgents: AgentType[],
    readers: AgentType[],
    symlinked: boolean
  ): Promise<void> {
    const key = `${scope}:${skill.name}`;
    let entry = skillsMap.get(key);
    if (!entry) {
      entry = {
        name: skill.name,
        description: skill.description,
        path,
        canonicalPath: path,
        scope,
        agents: [],
        ...(options.includeDetails && skill.metadata && { metadata: skill.metadata }),
      };
      skillsMap.set(key, entry);
    }
    for (const agent of installedAgents) {
      if (!entry.agents.includes(agent)) entry.agents.push(agent);
    }
    if (options.includeDetails && readers.length > 0) {
      const canonicalPath = symlinked ? await cachedRealpath(path) : undefined;
      const targets = (entry.targets ??= []);
      for (const agent of readers) {
        if (!targets.some((target) => target.agent === agent && target.path === path)) {
          targets.push({
            agent,
            path,
            mode: symlinked ? 'symlink' : 'copy',
            ...(canonicalPath && { canonicalPath }),
          });
        }
      }
    }
  }

  const detectedAgents = await detectInstalledAgents(cwd);
  const agentFilter = options.agentFilter;
  const agentFilterSet = agentFilter ? new Set(agentFilter) : undefined;
  const agentsToCheck = agentFilterSet
    ? detectedAgents.filter((a) => agentFilterSet.has(a))
    : detectedAgents;
  const agentsToCheckSet = new Set(agentsToCheck);

  const scopeTypes: Array<{ global: boolean }> = [];
  if (options.global === undefined) {
    scopeTypes.push({ global: false }, { global: true });
  } else {
    scopeTypes.push({ global: options.global });
  }

  for (const { global: isGlobal } of scopeTypes) {
    addScope({ global: isGlobal, path: getCanonicalSkillsDir(isGlobal, cwd) });

    // Resolve all agent dirs once per scope without materializing undetected AgentConfig proxies.
    const skillsDirs = getAgentSkillsDirMap(isGlobal, cwd);

    for (const agentType of agentsToCheck) {
      const agentDir = skillsDirs.get(agentType);
      if (!agentDir) {
        continue;
      }
      addAgentDir(isGlobal, agentDir, agentType);

      if (!isGlobal) {
        const subagents = agents[agentType].subagents;
        if (subagents) {
          for (const subagent of subagents.discover(cwd)) {
            addAgentDir(isGlobal, subagents.getSkillsDir(subagent, cwd), agentType);
          }
        }
      }
    }

    // Scan existing dirs of undetected agents too (e.g. installed with `--agent` before agent removal).
    for (const agentType of getAgentIds()) {
      if (agentFilterSet && !agentFilterSet.has(agentType)) continue;
      if (agentsToCheckSet.has(agentType)) continue;
      const agentDir = skillsDirs.get(agentType);
      if (!agentDir) continue;
      addAgentDir(isGlobal, agentDir, agentType, true);
    }
  }

  async function resolveDirPath(dir: string): Promise<string> {
    return (await cachedRealpath(dir)) ?? dir;
  }

  // Per-call caches keyed by resolved dir so linked agent dirs share scans in O(S + A).
  const dirEntriesCache = new Map<string, Promise<Dirent[] | null>>();
  function readResolvedDirEntries(realDir: string): Promise<Dirent[] | null> {
    let pending = dirEntriesCache.get(realDir);
    if (!pending) {
      pending = readdir(realDir, { withFileTypes: true }).catch(() => null);
      dirEntriesCache.set(realDir, pending);
    }
    return pending;
  }

  const skillCache = new Map<string, Promise<Skill | null>>();
  function loadSkillAtDir(skillDir: string, isSymlink = false): Promise<Skill | null> {
    if (isSymlink) {
      return resolveDirPath(skillDir).then((realDir) => loadSkillAtDir(realDir, false));
    }
    let pending = skillCache.get(skillDir);
    if (!pending) {
      pending = findSkillMdFile(skillDir).then((skillMdPath) =>
        skillMdPath
          ? parseSkillMd(skillMdPath, {
              includeInternal: true,
              silentMissing: true,
            })
          : null
      );
      skillCache.set(skillDir, pending);
    }
    return pending;
  }

  interface AgentBaseIndex {
    entriesByName: Map<string, Dirent>;
    hasEntry(name: string): Promise<boolean>;
    getSkillNames(): Promise<Set<string>>;
  }

  const agentBaseIndexCache = new Map<string, Promise<AgentBaseIndex | null>>();
  async function getAgentBaseIndex(agentBase: string): Promise<AgentBaseIndex | null> {
    const realBase = await resolveDirPath(agentBase);
    let pending = agentBaseIndexCache.get(realBase);
    if (!pending) {
      pending = readResolvedDirEntries(realBase).then((entries) => {
        if (!entries) return null;
        const entriesByName = new Map<string, Dirent>();
        for (const entry of entries) {
          entriesByName.set(entry.name, entry);
        }
        const linkAccessCache = new Map<string, Promise<boolean>>();
        let skillNamesPromise: Promise<Set<string>> | undefined;

        return {
          entriesByName,
          async hasEntry(name: string): Promise<boolean> {
            const candidate = join(realBase, name);
            if (!isPathSafe(realBase, candidate)) return false;
            const dirent = entriesByName.get(name);
            if (!dirent) return false;
            if (!dirent.isSymbolicLink()) return true;
            let accessCheck = linkAccessCache.get(name);
            if (!accessCheck) {
              accessCheck = access(candidate)
                .then(() => true)
                .catch(() => false);
              linkAccessCache.set(name, accessCheck);
            }
            return accessCheck;
          },
          getSkillNames(): Promise<Set<string>> {
            if (!skillNamesPromise) {
              skillNamesPromise = Promise.all(
                entries.map(async (agentEntry) => {
                  const candidateDir = join(realBase, agentEntry.name);
                  if (!(await isDirEntryOrSymlinkToDir(agentEntry, candidateDir))) return null;
                  if (!isPathSafe(realBase, candidateDir)) return null;
                  const candidateSkill = await loadSkillAtDir(
                    candidateDir,
                    agentEntry.isSymbolicLink()
                  );
                  return candidateSkill?.name ?? null;
                })
              ).then((names) => {
                const set = new Set<string>();
                for (const name of names) {
                  if (name !== null) set.add(name);
                }
                return set;
              });
            }
            return skillNamesPromise;
          },
        };
      });
      agentBaseIndexCache.set(realBase, pending);
    }
    return pending;
  }

  const scopeScanResults = await Promise.all(
    scopes.map(async (scope) => {
      const scopeReaders =
        scope.agentTypes ??
        agentFilter?.filter(
          (agent) =>
            (!scope.global || supportsGlobalInstall(agent)) &&
            getAgentBaseDir(agent, scope.global, cwd) === scope.path
        );
      if (scopeReaders?.length === 0) return null;
      const detectedReaders = scope.agentTypes?.filter((agent) => agentsToCheckSet.has(agent));

      const realScopePath = await resolveDirPath(scope.path);
      const entries = await readResolvedDirEntries(realScopePath);
      if (!entries) return null;

      const linkedSkillsDir =
        options.includeDetails &&
        (scope.agentTypes
          ? await linksToCanonicalDir(scope.path, getCanonicalSkillsDir(scope.global, cwd))
          : await hasDirectorySymlink(scope.path, scope.global ? homedir() : cwd));

      const entryResults = await Promise.all(
        entries.map(async (entry) => {
          const skillDir = join(scope.path, entry.name);
          if (!(await isDirEntryOrSymlinkToDir(entry, skillDir))) return null;

          const skill = await loadSkillAtDir(
            join(realScopePath, entry.name),
            entry.isSymbolicLink()
          );
          if (!skill) {
            return { skillDir, skill: null as Skill | null };
          }

          if (scope.agentTypes) {
            return {
              skillDir,
              skill,
              installedAgents: detectedReaders?.length ? detectedReaders : [scope.agentTypes[0]!],
              readers: scope.agentTypes,
              symlinked: entry.isSymbolicLink() || !!linkedSkillsDir,
            };
          }

          const sanitizedSkillName = sanitizeName(skill.name);
          const possibleNames = Array.from(
            new Set([
              entry.name,
              sanitizedSkillName,
              skill.name
                .toLowerCase()
                .replace(/\s+/g, '-')
                .replace(/[\/\\:\0]/g, ''),
            ])
          );

          const agentChecks = await Promise.all(
            agentsToCheck.map(async (agentType) => {
              const agent = agents[agentType];
              if (scope.global && agent.globalSkillsDir === undefined) {
                return null;
              }
              const agentBase = getAgentBaseDir(agentType, scope.global, cwd);

              if (agentBase === scope.path && isPathSafe(agentBase, skillDir)) {
                return { agentType, readsCanonical: true };
              }

              const index = await getAgentBaseIndex(agentBase);
              if (!index) return null;

              let found = false;
              for (const possibleName of possibleNames) {
                if (await index.hasEntry(possibleName)) {
                  found = true;
                  break;
                }
              }

              if (!found) {
                const skillNames = await index.getSkillNames();
                if (skillNames.has(skill.name)) {
                  found = true;
                }
              }

              return found ? { agentType, readsCanonical: agentBase === scope.path } : null;
            })
          );

          const installedAgents: AgentType[] = [];
          const canonicalReaders = scopeReaders ?? [];
          for (const check of agentChecks) {
            if (!check) continue;
            installedAgents.push(check.agentType);
            if (options.includeDetails && !agentFilter && check.readsCanonical) {
              canonicalReaders.push(check.agentType);
            }
          }

          return {
            skillDir,
            skill,
            installedAgents,
            readers: canonicalReaders,
            symlinked: entry.isSymbolicLink() || !!linkedSkillsDir,
          };
        })
      );

      return { scope, entryResults };
    })
  );

  for (const scan of scopeScanResults) {
    if (!scan) continue;
    const scopeKey = scan.scope.global ? 'global' : 'project';
    for (const item of scan.entryResults) {
      if (!item) continue;
      options.onSkillDirectory?.(item.skillDir, item.skill?.name);
      if (!item.skill) continue;
      await recordSkill(
        item.skill,
        item.skillDir,
        scopeKey,
        item.installedAgents!,
        item.readers!,
        item.symlinked!
      );
    }
  }

  return Array.from(skillsMap.values());
}
