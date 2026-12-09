import { lstatSync, readFileSync, readdirSync, type Stats } from 'fs';
import { lstat, realpath } from 'fs/promises';
import { dirname, isAbsolute, join, sep } from 'path';
import { agents, getEveSubagents } from '../../agents/definitions.ts';
import {
  cloneRepo,
  cleanupTempDir,
  fetchSubmodules,
  getHeadCommit,
  isCommitSha,
  isGitPathMissing,
} from '../../sources/git.ts';
import {
  getCanonicalPath,
  getInstallPath,
  getEveSubagentSkillsDir,
} from '../../agents/installer.ts';
import {
  computeSkillFolderHash,
  readLocalLock,
  type LocalSkillLockEntry,
} from '../../lock/local.ts';
import { sanitizeName } from '../../skills/sanitize.ts';
import { isExcluded } from '../../skills/hash.ts';
import type { AgentType } from '../../types.ts';
import { buildLocalCloneSource } from './source.ts';

const PRUNE_LOCK_FIELDS = [
  'source',
  'sourceUrl',
  'sourceType',
  'ref',
  'skillPath',
  'skillName',
  'computedHash',
  'commit',
] as const;

export type PruneLockEntry = Partial<Pick<LocalSkillLockEntry, (typeof PRUNE_LOCK_FIELDS)[number]>>;

function isWithin(root: string, targetPath: string): boolean {
  return targetPath === root || targetPath.startsWith(root + sep);
}

function fileMode(stats: { mode: number }): number {
  return stats.mode & 0o7777;
}

/** Returns stats, `null` on ENOENT, or `undefined` when the path cannot be inspected. */
function tryLstat(targetPath: string): Promise<Stats | null | undefined> {
  return lstat(targetPath).catch((error) =>
    (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : undefined
  );
}

function tryRealpath(targetPath: string): Promise<string | null> {
  return realpath(targetPath).catch(() => null);
}

/** Compare exact bytes and modes; lock hashes normalize or omit some content. */
function matchesInstalledCopy(referenceDir: string, installedDir: string): boolean {
  if (fileMode(lstatSync(referenceDir)) !== fileMode(lstatSync(installedDir))) return false;
  const sourceEntries = readdirSync(referenceDir, { withFileTypes: true }).filter(
    (entry) => !isExcluded(entry.name, entry.isDirectory())
  );
  const installedEntries = readdirSync(installedDir, { withFileTypes: true });
  if (sourceEntries.length !== installedEntries.length) return false;
  const installedNames = new Set(installedEntries.map((entry) => entry.name));

  for (const entry of sourceEntries) {
    if (!installedNames.has(entry.name)) return false;
    const sourcePath = join(referenceDir, entry.name);
    const installedPath = join(installedDir, entry.name);
    const sourceStats = lstatSync(sourcePath);
    const installedStats = lstatSync(installedPath);
    if (sourceStats.isDirectory() && installedStats.isDirectory()) {
      if (!matchesInstalledCopy(sourcePath, installedPath)) return false;
    } else if (sourceStats.isFile() && installedStats.isFile()) {
      if (
        fileMode(sourceStats) !== fileMode(installedStats) ||
        !readFileSync(sourcePath).equals(readFileSync(installedPath))
      ) {
        return false;
      }
    } else {
      // Symlinks, special files, and type changes require manual review.
      return false;
    }
  }
  return true;
}

/** Refuse to follow source symlinks or mistake an invalid SKILL.md for a deletion. */
async function upstreamPathIsMissing(checkout: string, skillPath: string): Promise<boolean> {
  const parts = skillPath.split(/[\\/]/).filter(Boolean);
  if (isAbsolute(skillPath) || parts.some((part) => part === '.' || part === '..')) return false;
  let currentPath = checkout;
  for (const part of parts) {
    currentPath = join(currentPath, part);
    const stats = await tryLstat(currentPath);
    if (stats === undefined || stats?.isSymbolicLink()) return false;
    if (stats === null) return isGitPathMissing(checkout, parts.join('/'));
  }
  return false;
}

async function inspectInstallPath(targetPath: string, folderName: string) {
  const stats = await tryLstat(targetPath);
  if (!stats) return stats;
  return {
    stats,
    resolvedPath: join(await realpath(dirname(targetPath)), folderName),
    target: await tryRealpath(targetPath),
  };
}

/** Verify every path removeCommand could delete against the original Git checkout. */
export async function pruneSkipReason(
  name: string,
  isGlobal: boolean,
  lockSkills?: Record<string, PruneLockEntry>,
  currentCheckout?: string
): Promise<string | null> {
  if (isGlobal) return 'the global lock does not contain a portable installed-content hash';
  if (!currentCheckout) return 'this source has no Git checkout to verify';
  if (name === '*') return 'the installed name is reserved by the remove command';
  const entry = lockSkills?.[name];
  if (!entry?.computedHash) return 'no trusted installed-content hash is available';
  if (entry.sourceType === 'local' || entry.sourceType === 'node_modules') {
    return 'the skill comes from a local source';
  }
  if (!entry.source || !entry.skillPath || !entry.commit || !isCommitSha(entry.commit)) {
    return 'the original source, path, or commit is unavailable';
  }
  if (entry.skillName && entry.skillName !== name) return 'the installed skill was renamed';

  const cloneSource = buildLocalCloneSource({ ...entry, source: entry.source });
  if (!cloneSource || !(await upstreamPathIsMissing(currentCheckout, entry.skillPath))) {
    return 'the current source path cannot be verified as deleted';
  }

  const originalCheckout = await cloneRepo(cloneSource, entry.commit).catch(() => null);
  if (!originalCheckout) return 'the original installed commit cannot be retrieved';

  try {
    await fetchSubmodules(originalCheckout);
    const headCommit = (await getHeadCommit(originalCheckout))?.toLowerCase();
    if (headCommit !== entry.commit.toLowerCase()) {
      return 'the original installed commit cannot be verified';
    }
    const referenceDir = join(originalCheckout, dirname(entry.skillPath));
    const isReferenceValid =
      isWithin(await realpath(originalCheckout), await realpath(referenceDir)) &&
      (await lstat(referenceDir)).isDirectory() &&
      (await computeSkillFolderHash(referenceDir)) === entry.computedHash;
    if (!isReferenceValid) return 'the original installed contents cannot be verified';

    const cwd = await realpath(process.cwd());
    const currentEntries = (await readLocalLock(cwd)).skills;
    const currentEntry = currentEntries[name];
    const folderName = sanitizeName(name);
    if (!currentEntry || PRUNE_LOCK_FIELDS.some((field) => currentEntry[field] !== entry[field])) {
      return 'the lock entry changed during update';
    }
    if (
      Object.keys(currentEntries).some((key) => key !== name && sanitizeName(key) === folderName)
    ) {
      return 'another lock entry uses the same install name';
    }

    const canonicalPath = getCanonicalPath(name, { cwd });
    const globalOptions = { global: true, cwd };
    const projectPaths = new Set<string>([canonicalPath]);
    const globalPaths = new Set<string>([getCanonicalPath(name, globalOptions)]);

    for (const [id, agent] of Object.entries(agents) as Array<
      [AgentType, (typeof agents)[AgentType]]
    >) {
      projectPaths.add(getInstallPath(name, id, { cwd }));
      projectPaths.add(join(cwd, agent.skillsDir, folderName));
      if (agent.globalSkillsDir) {
        globalPaths.add(getInstallPath(name, id, globalOptions));
        globalPaths.add(join(agent.globalSkillsDir, folderName));
      }
      if (id === 'eve') {
        for (const subagent of getEveSubagents(cwd)) {
          projectPaths.add(join(getEveSubagentSkillsDir(subagent, cwd), folderName));
        }
      }
    }

    const resolvedGlobalPaths = new Set<string>();
    const globalTargets = new Set<string>();
    for (const globalPath of globalPaths) {
      const inspected = await inspectInstallPath(globalPath, folderName);
      if (inspected === undefined) return 'a global install path cannot be inspected';
      if (!inspected) continue;
      if (!inspected.target) return 'a global install path cannot be resolved';
      resolvedGlobalPaths.add(inspected.resolvedPath);
      globalTargets.add(inspected.target);
    }

    for (const installPath of projectPaths) {
      const inspected = await inspectInstallPath(installPath, folderName);
      if (inspected === undefined) return 'an install path cannot be inspected';
      if (!inspected) continue;
      const isSharedWithGlobal =
        resolvedGlobalPaths.has(inspected.resolvedPath) ||
        (!!inspected.target && globalTargets.has(inspected.target));
      if (isSharedWithGlobal) return 'an install path is shared with global skills';
      if (!isWithin(cwd, inspected.resolvedPath)) {
        return 'an install path resolves outside the project';
      }
      if (inspected.stats.isSymbolicLink()) {
        if (installPath === canonicalPath) return 'the canonical skill is a symlink';
        if (!inspected.target || inspected.target !== (await tryRealpath(canonicalPath))) {
          return 'an agent link does not point to the canonical skill';
        }
        continue;
      }
      if (!inspected.stats.isDirectory()) return 'an install path is not a directory';
      if (!matchesInstalledCopy(referenceDir, installPath)) {
        return 'it has local changes or cannot be verified';
      }
    }
    return null;
  } catch {
    return 'the installed or original contents cannot be inspected';
  } finally {
    await cleanupTempDir(originalCheckout);
  }
}
