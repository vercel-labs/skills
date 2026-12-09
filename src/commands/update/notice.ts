import { getSkillFolderHashFromTree, type RepoTree, type TreeEntry } from '../../sources/blob.ts';
import { isCI } from '../../utils/ci.ts';
import { httpConcurrency, mapConcurrent } from '../../utils/concurrency.ts';
import { getGitHubHost } from '../../sources/github-host.ts';
import { readLocalLock } from '../../lock/local.ts';
import { readSkillLock } from '../../lock/global.ts';

/** The whole check gives up after this long and prints nothing. */
const CHECK_BUDGET_MS = 1500;
/** Leave the anonymous rate limit to the commands that need it. */
const MIN_RATE_LIMIT_REMAINING = 10;

const TREE_SHA = /^[0-9a-f]{40}$/i;

/** A locked GitHub skill whose folder at `pin` can be compared with the tip of `ref`. */
interface LockedGitHubSkill {
  repo: string;
  ref?: string;
  skillPath: string;
  /** The folder's tree SHA at install, or the commit to read it at. */
  pin: { hash: string } | { commit: string };
}

/** Only a person at a terminal sees the notice; scripts, agents and CI skip the requests. */
export function shouldCheckForUpdates(): boolean {
  return process.stdin.isTTY === true && process.stdout.isTTY === true && !isCI();
}

export interface UpdateNoticeOptions {
  cwd?: string;
  /** Lock names to leave out, e.g. the skills the running command is installing. */
  exclude?: Iterable<string>;
}

async function lockedSkills(
  global: boolean,
  { cwd = process.cwd(), exclude = [] }: UpdateNoticeOptions
): Promise<LockedGitHubSkill[]> {
  const skip = new Set(exclude);
  const entries = <T>(skills: Record<string, T>) =>
    Object.entries(skills)
      .filter(([name]) => !skip.has(name))
      .map(([, entry]) => entry);
  if (global) {
    const lock = await readSkillLock();
    return entries(lock.skills).flatMap((entry) =>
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
  return entries(lock.skills).flatMap((entry) =>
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
 * Count the installed GitHub skills in one scope whose folder changed upstream,
 * or null when the check could not finish. One anonymous Trees API request per
 * repo and ref (plus one per locked commit for project skills), no auth
 * fallbacks or clones, and a fixed time budget.
 */
export async function countOutdatedSkills(
  global: boolean,
  options: UpdateNoticeOptions = {}
): Promise<number | null> {
  const skills = await lockedSkills(global, options).catch(() => null);
  if (!skills?.length) return skills && 0;

  const signal = AbortSignal.timeout(CHECK_BUDGET_MS);
  const host = getGitHubHost();
  const apiBase = host === 'github.com' ? 'https://api.github.com' : `https://${host}/api/v3`;
  // Low on rate limit: stop sending requests, and report nothing rather than a partial count
  let exhausted = false;
  let incomplete = false;

  const fetchTree = async (repo: string, ref: string): Promise<RepoTree | null> => {
    if (exhausted || signal.aborted) {
      incomplete = true;
      return null;
    }
    try {
      const response = await fetch(
        `${apiBase}/repos/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`,
        { headers: { Accept: 'application/vnd.github.v3+json' }, signal }
      );
      const remaining = response.headers.get('x-ratelimit-remaining');
      if (remaining !== null && Number(remaining) < MIN_RATE_LIMIT_REMAINING) exhausted = true;
      if (!response.ok) {
        // A rate-limited answer says nothing about the skill
        if (response.status === 403 || response.status === 429) incomplete = true;
        return null;
      }
      const { sha, tree } = (await response.json()) as { sha?: unknown; tree?: unknown };
      if (typeof sha !== 'string' || !Array.isArray(tree)) return null;
      return { sha, branch: ref, tree: tree as TreeEntry[] };
    } catch {
      return null;
    }
  };

  const trees = new Map<string, Promise<RepoTree | null>>();
  const treeAt = (repo: string, ref: string) => {
    const key = `${repo}\n${ref}`;
    let tree = trees.get(key);
    if (!tree) {
      tree = fetchTree(repo, ref);
      trees.set(key, tree);
    }
    return tree;
  };

  const outdated = await mapConcurrent(
    skills,
    async ({ repo, ref, skillPath, pin }) => {
      const tip = await treeAt(repo, ref ?? 'HEAD');
      const latest = tip && getSkillFolderHashFromTree(tip, skillPath);
      if (!latest) return false;
      if ('hash' in pin) return latest !== pin.hash;
      const pinned = await treeAt(repo, pin.commit);
      const installed = pinned && getSkillFolderHashFromTree(pinned, skillPath);
      return !!installed && latest !== installed;
    },
    httpConcurrency()
  );
  if (incomplete || signal.aborted) return null;
  return outdated.filter(Boolean).length;
}

/** The notice `add` prints after installing, or null when there is nothing to say. */
export async function getUpdateNotice(
  global: boolean,
  options: UpdateNoticeOptions = {}
): Promise<string | null> {
  if (!shouldCheckForUpdates()) return null;
  const count = await countOutdatedSkills(global, options).catch(() => null);
  if (!count) return null;
  const scope = global ? 'global' : 'project';
  const verb = count === 1 ? 'skill has' : 'skills have';
  return `${count} ${scope} ${verb} new updates. Run \`npx skills update ${global ? '-g' : '-p'}\` to update them.`;
}
