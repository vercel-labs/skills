import { getSkillFolderHashFromTree, type RepoTree, type TreeEntry } from '../../sources/blob.ts';
import { isCI } from '../../utils/ci.ts';
import { mapConcurrent } from '../../utils/concurrency.ts';
import { getGitHubHost } from '../../sources/github-host.ts';
import { readLocalLock } from '../../lock/local.ts';
import { readSkillLock } from '../../lock/global.ts';
const TREE_SHA = /^[0-9a-f]{40}$/i;
export interface UpdateNoticeOptions {
  cwd?: string;
  exclude?: Iterable<string>;
}
export function shouldCheckForUpdates(): boolean {
  return process.stdin.isTTY === true && process.stdout.isTTY === true && !isCI();
}
export async function countOutdatedSkills(
  g: boolean,
  o: UpdateNoticeOptions = {}
): Promise<number | null> {
  const skip = new Set(o.exclude);
  const lock = await (g ? readSkillLock() : readLocalLock(o.cwd ?? process.cwd())).catch(
    () => null
  );
  if (!lock) return null;
  const skills = Object.entries(lock.skills).flatMap(([name, e]) => {
    if (skip.has(name) || e.sourceType !== 'github' || !e.skillPath) return [];
    const h =
      g && 'skillFolderHash' in e && TREE_SHA.test(e.skillFolderHash) ? e.skillFolderHash : '';
    const c = !g && 'commit' in e ? e.commit : '';
    return h || c ? [{ repo: e.source, ref: e.ref, sp: e.skillPath, h, c }] : [];
  });
  if (!skills.length) return 0;
  const signal = AbortSignal.timeout(1500);
  const host = getGitHubHost();
  const base = host === 'github.com' ? 'https://api.github.com' : `https://${host}/api/v3`;
  const headers = { Accept: 'application/vnd.github.v3+json' };
  let [exhausted, incomplete] = [false, false];
  const fetchTree = async (repo: string, ref: string): Promise<RepoTree | null> => {
    if (exhausted || signal.aborted) return ((incomplete = true), null);
    try {
      const url = `${base}/repos/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`;
      const res = await fetch(url, { headers, signal });
      const rem = res.headers.get('x-ratelimit-remaining');
      if (rem !== null && Number(rem) < 10) exhausted = true;
      if (!res.ok) return ((incomplete ||= res.status === 403 || res.status === 429), null);
      const { sha, tree } = (await res.json()) as { sha?: unknown; tree?: unknown };
      if (typeof sha === 'string' && Array.isArray(tree))
        return { sha, branch: ref, tree: tree as TreeEntry[] };
    } catch {}
    return null;
  };
  const trees = new Map<string, Promise<RepoTree | null>>();
  const hashAt = async (repo: string, ref: string, p: string) => {
    const k = `${repo}\n${ref}`;
    const t = await (trees.get(k) ?? trees.set(k, fetchTree(repo, ref)).get(k)!);
    return t && getSkillFolderHashFromTree(t, p);
  };
  const outdated = await mapConcurrent(skills, async ({ repo, ref, sp, h, c }) => {
    const latest = await hashAt(repo, ref ?? 'HEAD', sp);
    if (!latest) return false;
    const inst = h || (await hashAt(repo, c!, sp));
    return !!inst && latest !== inst;
  });
  return incomplete || signal.aborted ? null : outdated.filter(Boolean).length;
}
export async function getUpdateNotice(g: boolean, o: UpdateNoticeOptions = {}) {
  const n = shouldCheckForUpdates() ? await countOutdatedSkills(g, o).catch(() => null) : null;
  if (!n) return null;
  const [s, f] = g ? ['global', '-g'] : ['project', '-p'];
  return `${n} ${s} ${n === 1 ? 'skill has' : 'skills have'} new updates. Run \`npx skills update ${f}\` to update them.`;
}
