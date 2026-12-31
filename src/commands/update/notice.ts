import { getSkillFolderHashFromTree, parseRepoTree, type RepoTree } from '../../sources/blob.ts';
import { isCI } from '../../utils/ci.ts';
import { httpConcurrency, mapConcurrent } from '../../utils/concurrency.ts';
import { getGitHubHost } from '../../sources/github-host.ts';
import { readLocalLock } from '../../lock/local.ts';
import { readSkillLock } from '../../lock/global.ts';

const CHECK_BUDGET_MS = 1500;
const MIN_RATE_LIMIT_REMAINING = 10;

const TREE_SHA = /^[0-9a-f]{40}$/i;

interface LockedGitHubSkill {
  repo: string;
  ref?: string;
  skillPath: string;
  pin: { hash: string } | { commit: string };
}

/** Run notice checks in interactive terminals only (skip CI, scripts, and agents). */
export function shouldCheckForUpdates(): boolean {
  return process.stdin.isTTY === true && process.stdout.isTTY === true && !isCI();
}

export interface UpdateNoticeOptions {
  cwd?: string;
  exclude?: Iterable<string>;
}

async function readLockedGitHubSkills(
  global: boolean,
  { cwd = process.cwd(), exclude = [] }: UpdateNoticeOptions
): Promise<LockedGitHubSkill[]> {
  const skip = new Set(exclude);
  const lock = global ? await readSkillLock() : await readLocalLock(cwd);
  return Object.entries(lock.skills).flatMap(([name, entry]) => {
    if (skip.has(name) || entry.sourceType !== 'github' || !entry.skillPath) return [];
    const pin =
      global && 'skillFolderHash' in entry && TREE_SHA.test(entry.skillFolderHash)
        ? { hash: entry.skillFolderHash }
        : !global && 'commit' in entry && entry.commit
          ? { commit: entry.commit }
          : null;
    return pin ? [{ repo: entry.source, ref: entry.ref, skillPath: entry.skillPath, pin }] : [];
  });
}

/** Count outdated GitHub skills in one scope via bounded anonymous Trees API requests (`null` if incomplete). */
export async function countOutdatedSkills(
  global: boolean,
  options: UpdateNoticeOptions = {}
): Promise<number | null> {
  const skills = await readLockedGitHubSkills(global, options).catch(() => null);
  if (!skills?.length) return skills && 0;

  const signal = AbortSignal.timeout(CHECK_BUDGET_MS);
  const host = getGitHubHost();
  const apiBase = host === 'github.com' ? 'https://api.github.com' : `https://${host}/api/v3`;
  // Bail on low rate limit rather than reporting a partial count.
  let exhausted = false;
  let incomplete = false;

  const fetchTree = async (repo: string, ref: string): Promise<RepoTree | null> => {
    if (exhausted || incomplete || signal.aborted) {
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
        if (response.status === 403 || response.status === 429 || response.status >= 500)
          incomplete = true;
        return null;
      }
      const result = parseRepoTree(await response.json(), ref);
      if (!result || result === 'truncated') {
        incomplete = true;
        return null;
      }
      return result;
    } catch {
      incomplete = true;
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
