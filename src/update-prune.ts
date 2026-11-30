import { lstatSync, readFileSync, readdirSync } from 'fs';
import { lstat, realpath } from 'fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'path';
import { agents, getEveSubagents } from './agents.ts';
import { cloneRepo, cleanupTempDir, getHeadCommit, isCommitSha, isGitPathMissing } from './git.ts';
import { getCanonicalPath, getInstallPath, getEveSubagentSkillsDir } from './installer.ts';
import { computeSkillFolderHash, readLocalLock, type LocalSkillLockEntry } from './local-lock.ts';
import { sanitizeName } from './sanitize.ts';
import { isExcluded } from './skill-hash.ts';
import { isSubpathSafe } from './skills.ts';
import type { AgentType } from './types.ts';
import { buildLocalCloneSource } from './update-source.ts';

export type PruneLockEntry = Partial<
  Pick<
    LocalSkillLockEntry,
    | 'source'
    | 'sourceUrl'
    | 'sourceType'
    | 'ref'
    | 'skillPath'
    | 'skillName'
    | 'computedHash'
    | 'commit'
  >
>;

/** Compare exact bytes and modes; lock hashes normalize or omit some content. */
function matchesInstalledCopy(reference: string, installed: string): boolean {
  if ((lstatSync(reference).mode & 0o7777) !== (lstatSync(installed).mode & 0o7777)) return false;
  const sourceEntries = readdirSync(reference, { withFileTypes: true }).filter(
    (entry) => !isExcluded(entry.name, entry.isDirectory())
  );
  const installedEntries = readdirSync(installed, { withFileTypes: true });
  if (sourceEntries.length !== installedEntries.length) return false;
  const names = new Set(installedEntries.map((entry) => entry.name));
  for (const entry of sourceEntries) {
    if (!names.has(entry.name)) return false;
    const sourcePath = join(reference, entry.name);
    const installedPath = join(installed, entry.name);
    const sourceStats = lstatSync(sourcePath);
    const installedStats = lstatSync(installedPath);
    if (sourceStats.isDirectory() && installedStats.isDirectory()) {
      if (!matchesInstalledCopy(sourcePath, installedPath)) return false;
    } else if (sourceStats.isFile() && installedStats.isFile()) {
      if (
        (sourceStats.mode & 0o7777) !== (installedStats.mode & 0o7777) ||
        !readFileSync(sourcePath).equals(readFileSync(installedPath))
      )
        return false;
    } else {
      // Symlinks, special files, and type changes require manual review.
      return false;
    }
  }
  return true;
}

/** Refuse to follow source symlinks or mistake an invalid SKILL.md for a deletion. */
async function upstreamPathIsMissing(checkout: string, skillPath: string): Promise<boolean> {
  if (!isSubpathSafe(checkout, skillPath) || isAbsolute(skillPath)) return false;
  const parts = skillPath.split(/[\\/]/).filter(Boolean);
  if (parts.some((part) => part === '.' || part === '..')) return false;
  let path = checkout;
  for (const part of parts) {
    path = join(path, part);
    try {
      const stats = await lstat(path);
      if (stats.isSymbolicLink()) return false;
    } catch (error) {
      return (
        (error as NodeJS.ErrnoException).code === 'ENOENT' &&
        isGitPathMissing(checkout, parts.join('/'))
      );
    }
  }
  return false;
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

  let original: string;
  try {
    original = await cloneRepo(cloneSource, entry.commit);
  } catch {
    return 'the original installed commit cannot be retrieved';
  }
  try {
    if ((await getHeadCommit(original))?.toLowerCase() !== entry.commit.toLowerCase()) {
      return 'the original installed commit cannot be verified';
    }
    const reference = join(original, dirname(entry.skillPath));
    const referenceReal = await realpath(reference);
    const originalReal = await realpath(original);
    const referenceRelative = relative(originalReal, referenceReal);
    if (
      referenceRelative === '..' ||
      referenceRelative.startsWith(`..${sep}`) ||
      isAbsolute(referenceRelative) ||
      !(await lstat(reference)).isDirectory() ||
      (await computeSkillFolderHash(reference)) !== entry.computedHash
    )
      return 'the original installed contents cannot be verified';

    const cwd = await realpath(process.cwd());
    const currentEntries = (await readLocalLock(cwd)).skills;
    const current = currentEntries[name];
    const folderName = sanitizeName(name);
    if (
      !current ||
      current.source !== entry.source ||
      current.sourceUrl !== entry.sourceUrl ||
      current.sourceType !== entry.sourceType ||
      current.ref !== entry.ref ||
      current.skillPath !== entry.skillPath ||
      current.commit !== entry.commit ||
      current.computedHash !== entry.computedHash ||
      current.skillName !== entry.skillName
    ) {
      return 'the lock entry changed during update';
    }
    if (
      Object.keys(currentEntries).some((key) => key !== name && sanitizeName(key) === folderName)
    ) {
      return 'another lock entry uses the same install name';
    }
    const canonical = getCanonicalPath(name, { cwd });
    const paths = new Set<string>([canonical]);
    const globalPaths = new Set<string>([getCanonicalPath(name, { global: true, cwd })]);
    for (const [id, agent] of Object.entries(agents) as Array<
      [AgentType, (typeof agents)[AgentType]]
    >) {
      paths.add(getInstallPath(name, id, { cwd }));
      paths.add(join(cwd, agent.skillsDir, folderName));
      if (agent.globalSkillsDir) {
        globalPaths.add(getInstallPath(name, id, { global: true, cwd }));
        globalPaths.add(join(agent.globalSkillsDir, folderName));
      }
      if (id === 'eve') {
        for (const subagent of getEveSubagents(cwd)) {
          paths.add(join(getEveSubagentSkillsDir(subagent, cwd), folderName));
        }
      }
    }

    const resolvedGlobalPaths = new Set<string>();
    const globalTargets = new Set<string>();
    for (const globalPath of globalPaths) {
      try {
        await lstat(globalPath);
        resolvedGlobalPaths.add(join(await realpath(dirname(globalPath)), folderName));
        const target = await realpath(globalPath).catch(() => null);
        if (!target) return 'a global install path cannot be resolved';
        globalTargets.add(target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          return 'a global install path cannot be inspected';
        }
      }
    }

    for (const path of paths) {
      let stats;
      try {
        stats = await lstat(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        return 'an install path cannot be inspected';
      }
      const resolvedPath = join(await realpath(dirname(path)), folderName);
      const target = await realpath(path).catch(() => null);
      if (resolvedGlobalPaths.has(resolvedPath) || (target && globalTargets.has(target))) {
        return 'an install path is shared with global skills';
      }
      const relativePath = relative(cwd, resolvedPath);
      if (
        relativePath === '..' ||
        relativePath.startsWith(`..${sep}`) ||
        isAbsolute(relativePath)
      ) {
        return 'an install path resolves outside the project';
      }
      if (stats.isSymbolicLink()) {
        if (path === canonical) return 'the canonical skill is a symlink';
        const canonicalTarget = await realpath(canonical).catch(() => null);
        if (!target || target !== canonicalTarget) {
          return 'an agent link does not point to the canonical skill';
        }
        continue;
      }
      if (!stats.isDirectory()) return 'an install path is not a directory';
      if (!matchesInstalledCopy(reference, path)) {
        return 'it has local changes or cannot be verified';
      }
    }
    return null;
  } catch {
    return 'the installed or original contents cannot be inspected';
  } finally {
    await cleanupTempDir(original);
  }
}
