import {
  mkdir,
  cp,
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
import { existsSync } from 'fs';
import { join, basename, normalize, resolve, sep, relative, dirname, extname } from 'path';
import { homedir, platform } from 'os';
import type { Skill, AgentType } from '../types.ts';
import type { WellKnownSkill } from '../sources/wellknown.ts';
import {
  agents,
  detectInstalledAgents,
  isUniversalAgent,
  readsCanonicalGlobally,
  getEveSubagents,
  EVE_SUBAGENTS_DIR,
} from './definitions.ts';
import { AGENTS_DIR, SKILLS_SUBDIR } from '../utils/constants.ts';
import { diagnostics, warn } from '../diagnostics.ts';
import { parseFrontmatter, setFrontmatterName } from '../skills/frontmatter.ts';
import { stringify } from 'yaml';
import { parseSkillMd } from '../skills/discovery.ts';
import { isExcluded, isExcludedPath } from '../skills/hash.ts';
import { sanitizeMetadata, sanitizeName } from '../skills/sanitize.ts';

export { sanitizeName };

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
  eveSubagent?: string;
  /** Create a missing agent-specific project root because the user selected this agent. */
  createMissingAgentRoot?: boolean;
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

/**
 * Validates that a path is within an expected base directory
 * @param basePath - The expected base directory
 * @param targetPath - The path to validate
 * @returns true if targetPath is within basePath
 */
function isPathSafe(basePath: string, targetPath: string): boolean {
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
  if (
    isGlobal ||
    isUniversalAgent(agentType) ||
    createMissingAgentRoot ||
    agents[agentType].createProjectSkillsDirByDefault
  ) {
    return false;
  }

  const agentRoot = agents[agentType].skillsDir.split('/')[0]!;
  return !existsSync(join(cwd, agentRoot));
}

// Dirent.isDirectory() is false for symlinks; follow and verify the target is a directory.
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

/**
 * Resolve the skills directory for a specific Eve subagent, relative to the
 * project root: `agent/subagents/<name>/skills`. The subagent name is
 * sanitized to prevent directory traversal when it originates from user input.
 */
export function getEveSubagentSkillsDir(subagent: string, cwd?: string): string {
  const baseDir = cwd || process.cwd();
  return join(baseDir, EVE_SUBAGENTS_DIR, sanitizeName(subagent), 'skills');
}

/**
 * Gets the base directory for an agent's skills, respecting universal agents.
 * Universal agents always use the canonical directory, which prevents
 * redundant symlinks and double-listing of skills.
 *
 * For Eve, an optional `eveSubagent` targets a subagent's skills directory
 * (`agent/subagents/<name>/skills`) instead of the root agent's `agent/skills`.
 */
export function getAgentBaseDir(
  agentType: AgentType,
  global: boolean,
  cwd?: string,
  eveSubagent?: string
): string {
  if (global ? readsCanonicalGlobally(agentType) : isUniversalAgent(agentType)) {
    return getCanonicalSkillsDir(global, cwd);
  }

  // Eve subagents are inherently project-scoped — they live under the project's
  // agent/ directory, so the `global` flag does not apply here.
  if (agentType === 'eve' && eveSubagent) {
    return getEveSubagentSkillsDir(eveSubagent, cwd);
  }

  const agent = agents[agentType];
  const baseDir = global ? homedir() : cwd || process.cwd();

  if (global) {
    if (agent.globalSkillsDir === undefined) {
      // This should be caught by callers checking support
      return join(baseDir, agent.skillsDir);
    }
    return agent.globalSkillsDir;
  }

  return join(baseDir, agent.skillsDir);
}

/**
 * Names of the nested skills if `path` is an agent category directory, e.g. Hermes
 * `~/.hermes/skills/<category>/<skill>/SKILL.md` (#1723): a real directory with
 * no root SKILL.md and at least one child directory with a SKILL.md. Otherwise
 * `[]`. A skill that bundles child skills has a root SKILL.md, so it is not a
 * category. Symlinks are not categories: removing a link leaves its target alone.
 */
export async function findCategoryDirSkills(path: string): Promise<string[]> {
  const stats = await lstat(path).catch(() => undefined);
  if (!stats?.isDirectory() || existsSync(join(path, 'SKILL.md'))) return [];
  const entries = await readdir(path).catch(() => []);
  return entries.filter((name) => existsSync(join(path, name, 'SKILL.md')));
}

/** Throws if `path` is an agent category directory: deleting it would wipe unrelated skills. */
async function assertNotCategoryDir(path: string): Promise<void> {
  const skills = await findCategoryDirSkills(path);
  if (skills.length > 0) throw diagnostics.SKILLS_CATEGORY_DIR_CONFLICT({ path, skills });
}

/**
 * Cleans and recreates a directory for skill installation.
 *
 * This ensures:
 * 1. Renamed/deleted files from previous installs are removed
 * 2. Symlinks (including self-referential ones causing ELOOP) are handled
 *    when canonical and agent paths resolve to the same location
 */
async function cleanAndCreateDirectory(path: string): Promise<void> {
  await assertNotCategoryDir(path);
  try {
    await rm(path, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors - mkdir will fail if there's a real problem
  }
  await mkdir(path, { recursive: true });
}

/**
 * Resolve a path's parent directory through symlinks, keeping the final component.
 * This handles the case where a parent directory (e.g., ~/.claude/skills) is a symlink
 * to another location (e.g., ~/.agents/skills). In that case, computing relative paths
 * from the symlink path produces broken symlinks.
 *
 * Returns the real path of the parent + the original basename.
 * If realpath fails (parent doesn't exist), returns the original resolved path.
 */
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

/**
 * Creates a symlink, handling cross-platform differences
 * Returns true if symlink was created, false if fallback to copy is needed
 */
async function createSymlink(target: string, linkPath: string): Promise<boolean> {
  try {
    const resolvedTarget = resolve(target);
    const resolvedLinkPath = resolve(linkPath);

    // Use realpath to handle cases where parent directories are symlinked.
    // This prevents deleting the canonical directory if the agent directory
    // is a symlink to the canonical location.
    const [realTarget, realLinkPath] = await Promise.all([
      realpath(resolvedTarget).catch(() => resolvedTarget),
      realpath(resolvedLinkPath).catch(() => resolvedLinkPath),
    ]);

    if (realTarget === realLinkPath) {
      return true;
    }

    // Also check with symlinks resolved in parent directories.
    // This handles cases where e.g. ~/.claude/skills is a symlink to ~/.agents/skills,
    // so ~/.claude/skills/<skill> and ~/.agents/skills/<skill> are physically the same.
    const realTargetWithParents = await resolveParentSymlinks(target);
    const realLinkPathWithParents = await resolveParentSymlinks(linkPath);

    if (realTargetWithParents === realLinkPathWithParents) {
      return true;
    }

    // Throws past the catch below: falling back to copy would hit the same guard.
    await assertNotCategoryDir(linkPath);

    try {
      const stats = await lstat(linkPath);
      if (stats.isSymbolicLink()) {
        // A link that already resolves to target returned above, so this one points
        // elsewhere or nowhere.
        await rm(linkPath);
      } else {
        await rm(linkPath, { recursive: true });
      }
    } catch (err: unknown) {
      // ELOOP = circular symlink, ENOENT = doesn't exist
      // For ELOOP, try to remove the broken symlink
      if (err && typeof err === 'object' && 'code' in err && err.code === 'ELOOP') {
        try {
          await rm(linkPath, { force: true });
        } catch {
          // If we can't remove it, symlink creation will fail and trigger copy fallback
        }
      }
      // For ENOENT or other errors, continue to symlink creation
    }

    const linkDir = dirname(linkPath);
    await mkdir(linkDir, { recursive: true });

    // A relative link is resolved from the directory it physically lives in, so compute it
    // from the fully resolved linkDir. linkDir can itself be a symlink, e.g. ~/.claude/skills
    // pointing into a dotfiles repo.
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

/** Resolve and validate where a skill named `rawName` is installed for an agent. */
function resolveInstallTarget(rawName: string, agentType: AgentType, options: InstallOptions) {
  const isGlobal = options.global ?? false;
  const cwd = options.cwd || process.cwd();
  const installMode = options.mode ?? 'symlink';

  if (isGlobal && agents[agentType].globalSkillsDir === undefined) {
    return globalUnsupported(agentType, installMode);
  }

  // Sanitize skill name to prevent directory traversal
  const skillName = sanitizeName(rawName);

  // Agent-specific location (for symlink)
  const agentBase = getAgentBaseDir(agentType, isGlobal, cwd, options.eveSubagent);
  const agentDir = join(agentBase, skillName);

  // Canonical location: .agents/skills/<skill-name>
  const canonicalBase =
    agentType === 'eve' && installMode === 'symlink'
      ? agentBase
      : getCanonicalSkillsDir(isGlobal, cwd);
  const canonicalDir = join(canonicalBase, skillName);

  if (!isPathSafe(canonicalBase, canonicalDir) || !isPathSafe(agentBase, agentDir)) {
    return installFailure(agentDir, installMode, UNSAFE_NAME_ERROR);
  }

  return { isGlobal, cwd, installMode, canonicalDir, agentDir };
}

/** Where a skill's files come from, for `installForAgent`. */
interface InstallSource {
  /** Replace `dir` with the skill's files. */
  writeTo(dir: string): Promise<void>;
  /** The skill's directory on disk; in-memory skills (well-known, blob) have none. */
  path?: string;
  /** Honor the "don't create a missing agent project dir" rule (#2058). */
  skipMissingAgentRoot: boolean;
}

/**
 * Install one skill for one agent. Symlink mode writes the canonical copy and
 * symlinks the agent dir to it; copy mode writes straight to the agent dir;
 * link mode symlinks the canonical dir to the source directory.
 */
async function installForAgent(
  name: string,
  source: InstallSource,
  agentType: AgentType,
  options: InstallOptions
): Promise<InstallResult> {
  const target = resolveInstallTarget(name, agentType, options);
  if ('success' in target) return target;
  const { isGlobal, cwd, installMode, canonicalDir, agentDir } = target;
  // In-memory skills cannot be linked, so they report every non-copy install as a symlink.
  const mode = source.path ? installMode : 'symlink';
  const canonical = { success: true, path: canonicalDir, canonicalPath: canonicalDir, mode };
  const skipped = { skipped: true, skipReason: 'missing-agent-project-directory' } as const;

  try {
    // Never install onto (or inside) the source directory. This can happen with
    // agent-specific project directories like OpenClaw's "skills" when users run
    // `skills add ./skills --all`: the source `./skills/<name>` and destination
    // `./skills/<name>` are the same path. Cleaning the destination would delete
    // the user's source skill before we can link or copy it.
    if (source.path && pathsOverlap(source.path, agentDir)) {
      return { success: true, path: agentDir, mode: installMode, skipped: true };
    }

    // For project-level installs, don't create the config directory of a
    // non-universal agent the project doesn't use (.windsurf/, .kiro/, ...).
    // In symlink mode the skill is still available in .agents/skills/. Asked again
    // after the canonical write, which can create that directory (Eve's is inside it).
    const skipsAgentDir = () =>
      source.skipMissingAgentRoot &&
      shouldSkipProjectAgentDir(agentType, isGlobal, cwd, options.createMissingAgentRoot ?? false);

    // For copy mode, skip canonical directory and copy directly to agent location
    if (installMode === 'copy') {
      if (skipsAgentDir()) return { success: true, path: agentDir, mode: 'copy', ...skipped };
      await source.writeTo(agentDir);
      return { success: true, path: agentDir, mode: 'copy' };
    }
    // Reuse an existing canonical copy when only adding another agent's link.
    const sourceIsCanonical = !!source.path && resolve(source.path) === resolve(canonicalDir);
    if (source.path && !sourceIsCanonical && pathsOverlap(source.path, canonicalDir)) {
      return { ...canonical, skipped: true };
    }

    // Universal agents read the canonical global dir, so they need no agent-specific
    // symlink (e.g. ~/.copilot/skills), which would only duplicate the skill.
    const readsCanonical = isGlobal && readsCanonicalGlobally(agentType);
    // Check every target before writing, so a refusal leaves nothing behind (#1723).
    if (!sourceIsCanonical) await assertNotCategoryDir(canonicalDir);
    if (!readsCanonical && !skipsAgentDir()) await assertNotCategoryDir(agentDir);

    if (!sourceIsCanonical) {
      // Link mode: the canonical dir itself points at the source, nothing is copied.
      const linked =
        installMode === 'link' && !!source.path && (await createSymlink(source.path, canonicalDir));
      if (!linked) await source.writeTo(canonicalDir);
    }

    if (readsCanonical) return canonical;
    if (skipsAgentDir()) return { ...canonical, ...skipped };

    if (await createSymlink(canonicalDir, agentDir)) return { ...canonical, path: agentDir };
    // Symlink failed, fall back to copy
    await source.writeTo(agentDir);
    return { ...canonical, path: agentDir, symlinkFailed: true };
  } catch (error) {
    return installFailure(agentDir, installMode, error);
  }
}

/** Install a skill from its directory on disk. */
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
      skipMissingAgentRoot: true,
    },
    agentType,
    options
  );
}

/**
 * Set the frontmatter `name` of an installed skill, so a renamed skill is
 * invoked by its new name. `path` is a skill directory or Eve's flat
 * `<name>.md`. Symlinks are left alone: they point at a copy that is
 * rewritten on its own, or at the user's source (sync's link mode).
 */
export async function setInstalledSkillName(path: string, name: string): Promise<void> {
  const stats = await lstat(path).catch(() => null);
  if (!stats || stats.isSymbolicLink()) return;
  const file = stats.isDirectory() ? join(path, 'SKILL.md') : path;
  const fileStats = await lstat(file).catch(() => null);
  if (!fileStats?.isFile()) return;
  const raw = await readFile(file, 'utf-8');
  const renamed = setFrontmatterName(raw, name);
  if (renamed !== raw) await writeFile(file, renamed, 'utf-8');
}

function stripIgnoredEveFrontmatter(raw: string): string {
  const { data, content } = parseFrontmatter(raw);
  const eveData: Record<string, unknown> = {};

  if (typeof data.name === 'string') {
    eveData.name = data.name;
  }
  if (typeof data.description === 'string') {
    eveData.description = data.description;
  }
  if (typeof data.license === 'string') {
    eveData.license = data.license;
  }
  if (data.compatibility !== undefined) {
    eveData.compatibility = data.compatibility;
  }
  if (typeof data.version === 'string' || typeof data.version === 'number') {
    eveData.version = data.version;
  }
  if (data.metadata && typeof data.metadata === 'object' && !Array.isArray(data.metadata)) {
    eveData.metadata = data.metadata;
  }

  const keys = Object.keys(eveData);
  if (keys.length === 0) {
    return content.replace(/^\r?\n/u, '');
  }

  // Real nested YAML, not inline JSON
  const frontmatter = stringify(eveData).trimEnd();
  return `---\n${frontmatter}\n---\n${content.replace(/^\r?\n/u, '')}`;
}

/**
 * Whether `target` (an absolute, symlink-resolved path) is the skill root itself
 * or lives inside it. Both arguments must already be realpath-resolved so the
 * prefix comparison is not defeated by `..` segments or intermediate symlinks.
 */
function isWithinRoot(root: string, target: string): boolean {
  return target === root || target.startsWith(root + sep);
}

/**
 * What copyDirectory does with the symlink at `linkPath` under the skill root
 * `root` (a realpath): copy its target, or skip a dangling link (`broken`) or
 * one whose target leaves the root (`outside`).
 */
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
  return isWithinRoot(root, realTarget) ? 'copy' : 'outside';
}

const SKIPPED_SYMLINK = {
  broken: diagnostics.SKILLS_BROKEN_SYMLINK,
  outside: diagnostics.SKILLS_SYMLINK_OUTSIDE_SKILL,
};

/**
 * Refuse a skill whose copy would hold no SKILL.md. Discovery reads SKILL.md
 * through symlinks, but copyDirectory skips a link that leaves the skill
 * directory, so a skill folder made of such links would otherwise install as
 * an empty folder and be recorded as a success.
 */
async function assertSkillMdCopyable(skillDir: string): Promise<void> {
  const skillMd = join(skillDir, 'SKILL.md');
  const notCopyable = (reason: string) => diagnostics.SKILLS_SKILL_MD_NOT_COPYABLE({ reason });
  const entry = await lstat(skillMd).catch(() => null);
  if (!entry) throw notCopyable('SKILL.md is missing');
  if (!entry.isSymbolicLink()) return;
  switch (await symlinkVerdict(await realpath(skillDir), skillMd)) {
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
 * Recursively copy a skill directory, dereferencing symlinks so the installed
 * skill is self-contained after the temporary clone is cleaned up.
 *
 * A symlink can point anywhere, so a malicious skill could use one to copy
 * arbitrary host files (e.g. `../../../.env`, `/etc/passwd`, `~/.ssh`) into the
 * install tree, where a later deploy/push/publish would expose them. Every
 * entry is therefore checked individually: links whose real target escapes the
 * skill root are skipped, and directory links are walked here (never handed to
 * a recursive dereferencing `cp`) so links nested inside them get the same
 * check. Directories already on the current path are skipped to break cycles.
 * The archive/tar installer already rejects symlinks outright.
 */
export async function copyDirectory(
  src: string,
  dest: string,
  agentType?: AgentType,
  // Threaded through recursion: realpath of the skill root, and realpaths of
  // the directories on the current branch (for cycle detection).
  ctx?: { root: string; ancestors: ReadonlySet<string> }
): Promise<void> {
  const realSrc = await realpath(src);
  const root = ctx?.root ?? realSrc;
  if (ctx?.ancestors.has(realSrc)) {
    warn(diagnostics.SKILLS_SYMLINK_CYCLE({ path: src }));
    return;
  }
  const ancestors = new Set(ctx?.ancestors);
  ancestors.add(realSrc);

  await mkdir(dest, { recursive: true });
  const entries = await readdir(src, { withFileTypes: true });

  // Copy files and directories in parallel
  await Promise.all(
    entries
      .filter((entry) => !isExcluded(entry.name, entry.isDirectory()))
      .map(async (entry) => {
        const srcPath = join(src, entry.name);
        const destPath = join(dest, entry.name);
        let isDirectory = entry.isDirectory();

        if (entry.isSymbolicLink()) {
          const verdict = await symlinkVerdict(root, srcPath);
          if (verdict !== 'copy') {
            warn(SKIPPED_SYMLINK[verdict]({ path: srcPath }));
            return;
          }
          isDirectory = (await stat(srcPath)).isDirectory();
          if (isDirectory && isExcluded(entry.name, true)) return;
        }

        if (isDirectory) {
          await copyDirectory(srcPath, destPath, agentType, { root, ancestors });
          return;
        }

        if (agentType === 'eve' && entry.name.toLowerCase() === 'skill.md') {
          await writeFile(destPath, stripIgnoredEveFrontmatter(await readFile(srcPath, 'utf-8')));
          return;
        }

        // Regular file, or a symlink to a file inside the skill (checked above):
        // copy its contents rather than the link itself.
        await cp(srcPath, destPath, { dereference: true });
        const sourceStats = await stat(srcPath);
        await chmod(destPath, sourceStats.mode & 0o777);
      })
  );
}

function isEvePackagedSkill(files: Array<{ path: string; contents?: string }>): boolean {
  return files.some((file) => basename(file.path).toLowerCase() === 'skill.md');
}

function toEveFlatSkillFileName(installName: string): string {
  return `${sanitizeName(installName)}.md`;
}

function getEveFlatSkillMarkdown(files: Array<{ path: string; contents: string }>): string {
  const skillFile = files.find((file) => basename(file.path).toLowerCase() === 'skill.md');
  if (skillFile) return stripIgnoredEveFrontmatter(skillFile.contents);

  const markdownFile = files.find((file) => extname(file.path).toLowerCase() === '.md');
  return markdownFile ? stripIgnoredEveFrontmatter(markdownFile.contents) : '';
}

export async function isSkillInstalled(
  skillName: string,
  agentType: AgentType,
  options: { global?: boolean; cwd?: string; eveSubagent?: string } = {}
): Promise<boolean> {
  const agent = agents[agentType];
  const sanitized = sanitizeName(skillName);

  // Agent doesn't support global installation
  if (options.global && agent.globalSkillsDir === undefined) {
    return false;
  }

  const targetBase = options.global
    ? agent.globalSkillsDir!
    : agentType === 'eve' && options.eveSubagent
      ? getEveSubagentSkillsDir(options.eveSubagent, options.cwd)
      : join(options.cwd || process.cwd(), agent.skillsDir);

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
  options: { global?: boolean; cwd?: string; eveSubagent?: string } = {}
): string {
  const sanitized = sanitizeName(skillName);

  const targetBase = getAgentBaseDir(
    agentType,
    options.global ?? false,
    options.cwd,
    options.eveSubagent
  );
  const installPath = join(targetBase, sanitized);

  if (!isPathSafe(targetBase, installPath)) {
    throw diagnostics.SKILLS_UNSAFE_SKILL_NAME();
  }

  return installPath;
}

/**
 * Gets the canonical .agents/skills/<skill> path
 */
export function getCanonicalPath(
  skillName: string,
  options: { global?: boolean; cwd?: string; agent?: AgentType; eveSubagent?: string } = {}
): string {
  const sanitized = sanitizeName(skillName);
  const canonicalBase =
    options.agent === 'eve'
      ? getAgentBaseDir('eve', options.global ?? false, options.cwd, options.eveSubagent)
      : getCanonicalSkillsDir(options.global ?? false, options.cwd);
  const canonicalPath = join(canonicalBase, sanitized);

  if (!isPathSafe(canonicalBase, canonicalPath)) {
    throw diagnostics.SKILLS_UNSAFE_SKILL_NAME();
  }

  return canonicalPath;
}

type SkillFile = readonly [path: string, content: string | Uint8Array];

/** Write in-memory skill files into an existing directory, skipping paths that escape it. */
async function writeSkillFiles(
  targetDir: string,
  files: Iterable<SkillFile>,
  agentType: AgentType,
  executables?: ReadonlySet<string>
): Promise<void> {
  for (const [filePath, content] of files) {
    const fullPath = join(targetDir, filePath);
    if (!isPathSafe(targetDir, fullPath)) continue;

    const parentDir = dirname(fullPath);
    if (parentDir !== targetDir) await mkdir(parentDir, { recursive: true });

    const stripEve =
      agentType === 'eve' &&
      typeof content === 'string' &&
      basename(filePath).toLowerCase() === 'skill.md';
    await writeFile(fullPath, stripEve ? stripIgnoredEveFrontmatter(content) : content, {
      mode: executables?.has(filePath) ? 0o755 : undefined,
    });
  }
}

/** Install a skill whose files are held in memory (well-known and blob skills). */
function installFilesForAgent(
  installName: string,
  files: () => Iterable<SkillFile>,
  executables: ReadonlySet<string> | undefined,
  agentType: AgentType,
  options: InstallOptions,
  skipMissingAgentRoot: boolean
): Promise<InstallResult> {
  const writeTo = async (dir: string) => {
    await cleanAndCreateDirectory(dir);
    await writeSkillFiles(dir, files(), agentType, executables);
  };
  return installForAgent(installName, { writeTo, skipMissingAgentRoot }, agentType, options);
}

/**
 * Install a well-known skill with multiple files.
 * The skill directory name is derived from the installName field.
 */
export function installWellKnownSkillForAgent(
  skill: WellKnownSkill,
  agentType: AgentType,
  options: { global?: boolean; cwd?: string; mode?: InstallMode; eveSubagent?: string } = {}
): Promise<InstallResult> {
  return installFilesForAgent(
    skill.installName,
    () => skill.files,
    skill.executables,
    agentType,
    options,
    false
  );
}

/**
 * Install a blob-downloaded skill (fetched from skills.sh download API), which
 * arrives as an array of { path, contents } snapshot files.
 */
export async function installBlobSkillForAgent(
  skill: {
    installName: string;
    files: Array<{ path: string; contents: string }>;
    executables?: ReadonlySet<string>;
  },
  agentType: AgentType,
  options: InstallOptions = {}
): Promise<InstallResult> {
  if (agentType === 'eve' && !isEvePackagedSkill(skill.files)) {
    const installMode = options.mode ?? 'symlink';
    const isGlobal = options.global ?? false;
    if (isGlobal && agents.eve.globalSkillsDir === undefined) {
      return globalUnsupported(agentType, installMode);
    }
    const agentBase = getAgentBaseDir(
      agentType,
      isGlobal,
      options.cwd || process.cwd(),
      options.eveSubagent
    );
    const flatSkillPath = join(agentBase, toEveFlatSkillFileName(skill.installName));
    if (!isPathSafe(agentBase, flatSkillPath)) {
      return installFailure(flatSkillPath, installMode, UNSAFE_NAME_ERROR);
    }

    try {
      await mkdir(agentBase, { recursive: true });
      await rm(flatSkillPath, { recursive: true, force: true });
      await writeFile(flatSkillPath, getEveFlatSkillMarkdown(skill.files), 'utf-8');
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
    options,
    true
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

/**
 * Lists all installed skills from canonical locations
 * @param options - Options for listing skills
 * @returns Array of installed skills with metadata
 */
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
  // Use a Map to deduplicate skills by scope:name
  const skillsMap: Map<string, InstalledSkill> = new Map();
  const scopes: Array<{ global: boolean; path: string; agentTypes?: AgentType[] }> = [];

  function addAgentDir(
    global: boolean,
    path: string,
    agent: AgentType,
    onlyIfPresent = false
  ): void {
    const existing = scopes.find((scope) => scope.path === path && scope.global === global);
    if (existing) {
      if (options.includeDetails) existing.agentTypes?.push(agent);
    } else if (!onlyIfPresent || existsSync(path)) {
      scopes.push({ global, path, agentTypes: [agent] });
    }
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
      const canonicalPath = symlinked ? await realpath(path).catch(() => undefined) : undefined;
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

  // Detect which agents are actually installed
  const detectedAgents = await detectInstalledAgents(cwd);
  const agentFilter = options.agentFilter;
  const agentsToCheck = agentFilter
    ? detectedAgents.filter((a) => agentFilter.includes(a))
    : detectedAgents;

  // Determine which scopes to scan
  const scopeTypes: Array<{ global: boolean }> = [];
  if (options.global === undefined) {
    scopeTypes.push({ global: false }, { global: true });
  } else {
    scopeTypes.push({ global: options.global });
  }

  // Build list of directories to scan: canonical + each installed agent's directory
  //
  // Scanning workflow:
  //
  //   detectInstalledAgents()
  //            │
  //            ▼
  //   for each scope (project / global)
  //            │
  //            ├──▶ scan canonical dir ──▶ .agents/skills, ~/.agents/skills
  //            │
  //            ├──▶ scan each installed agent's dir ──▶ .cursor/skills, .claude/skills, ...
  //            │
  //            ▼
  //   deduplicate by skill name
  //
  // Trade-off: More readdir() calls, but most non-existent dirs fail fast.
  // Skills in agent-specific dirs skip the expensive "check all agents" loop.
  //
  for (const { global: isGlobal } of scopeTypes) {
    // Add canonical directory
    scopes.push({ global: isGlobal, path: getCanonicalSkillsDir(isGlobal, cwd) });

    // Add each installed agent's skills directory
    for (const agentType of agentsToCheck) {
      const agent = agents[agentType];
      if (isGlobal && agent.globalSkillsDir === undefined) {
        continue;
      }
      const agentDir = isGlobal ? agent.globalSkillsDir! : join(cwd, agent.skillsDir);
      addAgentDir(isGlobal, agentDir, agentType);

      // Eve subagents keep their skills under agent/subagents/<name>/skills.
      // These are project-scoped, so only scan them for the project scope.
      if (agentType === 'eve' && !isGlobal) {
        for (const subagent of getEveSubagents(cwd)) {
          const subagentDir = getEveSubagentSkillsDir(subagent, cwd);
          addAgentDir(isGlobal, subagentDir, agentType);
        }
      }
    }

    // Also scan skill directories for agents NOT in agentsToCheck, in case
    // skills were installed with `--agent <name>` but the agent is no longer
    // detected (e.g. ~/.openclaw was removed).  Only add dirs that actually
    // exist on disk to avoid unnecessary readdir errors.
    const allAgentTypes = Object.keys(agents) as AgentType[];
    for (const agentType of allAgentTypes) {
      if (agentFilter && !agentFilter.includes(agentType)) continue;
      if (agentsToCheck.includes(agentType)) continue;
      const agent = agents[agentType];
      if (isGlobal && agent.globalSkillsDir === undefined) continue;
      const agentDir = isGlobal ? agent.globalSkillsDir! : join(cwd, agent.skillsDir);
      addAgentDir(isGlobal, agentDir, agentType, true);
    }
  }

  for (const scope of scopes) {
    try {
      const entries = await readdir(scope.path, { withFileTypes: true });
      const linkedSkillsDir =
        options.includeDetails &&
        (scope.agentTypes
          ? await linksToCanonicalDir(scope.path, getCanonicalSkillsDir(scope.global, cwd))
          : await hasDirectorySymlink(scope.path, scope.global ? homedir() : cwd));

      for (const entry of entries) {
        const skillDir = join(scope.path, entry.name);
        if (!(await isDirEntryOrSymlinkToDir(entry, skillDir))) continue;

        const skillMdPath = join(skillDir, 'SKILL.md');

        // Check if SKILL.md exists
        try {
          await stat(skillMdPath);
        } catch {
          options.onSkillDirectory?.(skillDir);
          // SKILL.md doesn't exist, skip this directory
          continue;
        }

        // Parse the skill
        const skill = await parseSkillMd(skillMdPath, { includeInternal: true });
        options.onSkillDirectory?.(skillDir, skill?.name);
        if (!skill) {
          continue;
        }

        const scopeKey = scope.global ? 'global' : 'project';
        // If scanning an agent-specific directory, attribute directly to that agent
        if (scope.agentTypes) {
          await recordSkill(
            skill,
            skillDir,
            scopeKey,
            [scope.agentTypes[0]!],
            scope.agentTypes,
            entry.isSymbolicLink() || !!linkedSkillsDir
          );
          continue;
        }

        // For canonical directory, check which agents have this skill
        const sanitizedSkillName = sanitizeName(skill.name);
        const installedAgents: AgentType[] = [];
        const canonicalReaders =
          options.includeDetails && agentFilter
            ? agentFilter.filter(
                (agent) =>
                  (!scope.global || agents[agent].globalSkillsDir !== undefined) &&
                  getAgentBaseDir(agent, scope.global, cwd) === scope.path
              )
            : [];

        for (const agentType of agentsToCheck) {
          const agent = agents[agentType];

          if (scope.global && agent.globalSkillsDir === undefined) {
            continue;
          }

          const agentBase = getAgentBaseDir(agentType, scope.global, cwd);
          let found = false;

          // Try exact directory name matches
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

          for (const possibleName of possibleNames) {
            const agentSkillDir = join(agentBase, possibleName);
            if (!isPathSafe(agentBase, agentSkillDir)) continue;

            try {
              await access(agentSkillDir);
              found = true;
              break;
            } catch {
              // Try next name
            }
          }

          // Fallback: scan all directories and check SKILL.md files
          // Handles cases where directory names don't match (e.g., "git-review" vs "Git Review Before Commit")
          if (!found) {
            try {
              const agentEntries = await readdir(agentBase, { withFileTypes: true });
              for (const agentEntry of agentEntries) {
                const candidateDir = join(agentBase, agentEntry.name);
                if (!(await isDirEntryOrSymlinkToDir(agentEntry, candidateDir))) continue;
                if (!isPathSafe(agentBase, candidateDir)) continue;

                try {
                  const candidateSkillMd = join(candidateDir, 'SKILL.md');
                  await stat(candidateSkillMd);
                  const candidateSkill = await parseSkillMd(candidateSkillMd, {
                    includeInternal: true,
                  });
                  if (candidateSkill && candidateSkill.name === skill.name) {
                    found = true;
                    break;
                  }
                } catch {
                  // Not a valid skill directory
                }
              }
            } catch {
              // Agent base directory doesn't exist
            }
          }

          if (found) {
            installedAgents.push(agentType);
            if (options.includeDetails && !agentFilter && agentBase === scope.path)
              canonicalReaders.push(agentType);
          }
        }

        await recordSkill(
          skill,
          skillDir,
          scopeKey,
          installedAgents,
          canonicalReaders,
          entry.isSymbolicLink() || !!linkedSkillsDir
        );
      }
    } catch {
      // Directory doesn't exist, skip
    }
  }

  return Array.from(skillsMap.values());
}
