import { isCommitSha } from '../../sources/git.ts';
import { GITHUB_FULL_NAME, parseSource } from '../../sources/parser.ts';
export interface UpdateSourceEntry {
  source: string;
  sourceUrl?: string;
  sourceType?: string;
  ref?: string;
  skillPath?: string;
}
export interface LocalUpdateSourceEntry extends UpdateSourceEntry {}
const bare = (s: string) => !s.includes(':') && !s.startsWith('.') && !s.startsWith('/');
const gitOrLab = (t?: string) => t === 'git' || t === 'gitlab';
const folderOf = (p: string) => p.replace(/\/?SKILL\.md$/, '').replace(/\/$/, '');
const ghOrGl = (s: string) => ['github.com', 'gitlab.com'].includes(URL.parse(s)?.hostname ?? '');
const subOk = (s: string) =>
  !/^(?:git@|ssh:\/\/)/.test(s) && !s.endsWith('.git') && (!/^https?:\/\//.test(s) || ghOrGl(s));
function normGH(s: string, shorthand = true): string | undefined {
  const r = s.replace(/^git@github\.com:/i, 'ssh://git@github.com/');
  const u = URL.parse(r.replace(/^(?:www\.)?github\.com\//i, 'https://github.com/'));
  let p = s;
  if (u) {
    const [h, pr] = [u.hostname.toLowerCase(), u.protocol];
    const ok =
      (pr === 'ssh:' && h === 'ssh.github.com' && u.port === '443') ||
      ((h === 'github.com' || h === 'www.github.com') &&
        ['http:', 'https:', 'ssh:'].includes(pr) &&
        (!u.port || (pr === 'ssh:' && u.port === '22')));
    if (!ok || u.search || u.hash) return undefined;
    p = u.pathname.slice(1);
  } else if (!shorthand) return undefined;
  const n = p.replace(/\/$/, '').replace(/\.git$/i, '');
  return GITHUB_FULL_NAME.test(n) ? n.toLowerCase() : undefined;
}
export function matchesUpdateSource(
  e: Partial<UpdateSourceEntry> & { sourceBaseUrl?: string },
  s?: string
): boolean {
  const [t, u] = [e.sourceType, e.sourceUrl || e.source];
  if (s === undefined || s === e.sourceUrl || s === e.sourceBaseUrl) return true;
  if (!(gitOrLab(t) && bare(s)) && s === e.source) return true;
  if ((t === 'github' || t === 'git') && e.source) {
    const repo = normGH(u!, t === 'github');
    if (repo) return repo === normGH(s);
  }
  if (!gitOrLab(t) || !/^https?:\/\//i.test(s)) return false;
  const p = parseSource(s);
  return p.type === t && !p.ref && !p.subpath && !p.skillFilter && p.url === u;
}
export function formatSourceInput(sourceUrl: string, ref?: string): string {
  return ref ? `${sourceUrl}#${ref}` : sourceUrl;
}
export function buildGitHubCompareUrl(cloneSource: string, installed?: string, upstream?: string) {
  if (!installed || !upstream || installed === upstream) return;
  if (!isCommitSha(installed) || !isCommitSha(upstream)) return;
  const r = normGH(cloneSource, false);
  if (r) return `https://github.com/${r}/compare/${installed}..${upstream}`;
}
const localSrc = (e: LocalUpdateSourceEntry) =>
  e.sourceUrl || (gitOrLab(e.sourceType) && bare(e.source) ? null : e.source);
const entrySrc = (e: UpdateSourceEntry, pref = false) =>
  e.sourceType && e.sourceType !== 'github' ? localSrc(e) : (pref && e.sourceUrl) || e.source;
function fmtPath(s: string | null, sp?: string, ref?: string): string | null {
  if (!s || !sp || !subOk(s)) return s ? formatSourceInput(s, ref) : null;
  const f = folderOf(sp);
  return formatSourceInput(f ? `${s}/${f}` : s, ref);
}
export function buildLocalCloneSource(e: LocalUpdateSourceEntry): string | null {
  const s = localSrc(e);
  return s && e.sourceType === 'github' && bare(s)
    ? `https://github.com/${s.replace(/\.git$/, '')}.git`
    : s;
}
export function shouldUseFullDepthForUpdate(e: LocalUpdateSourceEntry): boolean {
  const s = e.skillPath ? entrySrc(e) : null;
  return s !== null && !subOk(s);
}
export function lockedSubpathForUpdate(e: LocalUpdateSourceEntry): string | undefined {
  const sp = e.skillPath;
  return sp && shouldUseFullDepthForUpdate(e) ? folderOf(sp) || undefined : undefined;
}
export function buildUpdateInstallSource(e: UpdateSourceEntry): string | null {
  return fmtPath(entrySrc(e, !e.skillPath), e.skillPath, e.ref);
}
export function buildLocalUpdateSource(e: LocalUpdateSourceEntry): string | null {
  return fmtPath(localSrc(e), e.skillPath, e.ref);
}
