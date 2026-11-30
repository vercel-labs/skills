import { fetchRepoTree, getSkillFolderHashFromTree, type RepoTree } from './blob.ts';
import { mapConcurrent } from './concurrency.ts';
import { readLocalLock } from './local-lock.ts';
import { getGitHubToken, readSkillLock } from './skill-lock.ts';

/** A locked GitHub skill whose folder hash at `pin` can be compared with the tip of `ref`. */
interface LockedGitHubSkill {
  repo: string;
  ref?: string;
  skillPath: string;
  /** The folder's tree SHA at install, or the commit to read it at. */
  pin: { hash: string } | { commit: string };
}

const TREE_SHA = /^[0-9a-f]{40}$/i;

async function lockedSkills(global: boolean, cwd: string): Promise<LockedGitHubSkill[]> {
  if (global) {
    const lock = await readSkillLock();
    return Object.values(lock.skills).flatMap((entry) =>
      entry.sourceType === 'github' && entry.skillPath && TREE_SHA.test(entry.skillFolderHash)
        ? [
            {
              repo: entry.source,
              ref: entry.ref,
              skillPath: entry.skillPath,
              pin: { hash: entry.skillFolderHash },
            },
          ]
        : []
    );
  }
  const lock = await readLocalLock(cwd);
  // Project locks record a content hash, so compare the folder at the locked commit instead.
  return Object.values(lock.skills).flatMap((entry) =>
    entry.sourceType === 'github' && entry.skillPath && entry.commit
      ? [
          {
            repo: entry.source,
            ref: entry.ref,
            skillPath: entry.skillPath,
            pin: { commit: entry.commit },
          },
        ]
      : []
  );
}

/**
 * Count the installed GitHub skills in one scope whose folder changed upstream.
 * Uses one Trees API call per repo and ref (plus one per locked commit for
 * project skills); skills it cannot check, and any failure, count as current.
 */
export async function countOutdatedSkills(global: boolean, cwd = process.cwd()): Promise<number> {
  const skills = await lockedSkills(global, cwd).catch(() => []);
  if (skills.length === 0) return 0;

  const trees = new Map<string, Promise<RepoTree | null>>();
  const treeAt = (repo: string, ref: string | undefined) => {
    const key = `${repo}\n${ref ?? ''}`;
    let tree = trees.get(key);
    if (!tree) {
      tree = fetchRepoTree(repo, ref, getGitHubToken).catch(() => null);
      trees.set(key, tree);
    }
    return tree;
  };

  const outdated = await mapConcurrent(skills, async ({ repo, ref, skillPath, pin }) => {
    const tip = await treeAt(repo, ref);
    const latest = tip && getSkillFolderHashFromTree(tip, skillPath);
    if (!latest) return false;
    if ('hash' in pin) return latest !== pin.hash;
    const pinned = await treeAt(repo, pin.commit);
    const installed = pinned && getSkillFolderHashFromTree(pinned, skillPath);
    return !!installed && latest !== installed;
  });
  return outdated.filter(Boolean).length;
}

/** The notice `add` prints after installing, or null when nothing in that scope is outdated. */
export async function getUpdateNotice(
  global: boolean,
  cwd = process.cwd()
): Promise<string | null> {
  const count = await countOutdatedSkills(global, cwd).catch(() => 0);
  if (count === 0) return null;
  const scope = global ? 'global' : 'project';
  const verb = count === 1 ? 'skill has' : 'skills have';
  return `${count} ${scope} ${verb} new updates. Run \`npx skills update ${global ? '-g' : '-p'}\` to update them.`;
}
