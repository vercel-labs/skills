import { lstatSync } from 'fs';
import { isAbsolute, resolve, sep } from 'path';
import type { ParsedSource } from '../types.ts';
import { diagnostics } from '../diagnostics.ts';
import { getGitHubHost, isGitHubHost } from './github-host.ts';
import { isCommitSha } from './git.ts';

export const GITHUB_FULL_NAME = /^[A-Za-z0-9-]+\/(?!\.\.?$)[A-Za-z0-9._-]+$/;
const ALIASES: Record<string, string> = {
  'coinbase/agentWallet': 'coinbase/agentic-wallet-skills',
  'vercel-labs/vercel-skills': 'vercel-labs/agent-skills',
};

type WebUrl = { origin: string; host: string; hostname: string; segments: string[] };
const tryUrl = (s: string) => {
  try {
    return new URL(s);
  } catch {
    return null;
  }
};
const dec = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};
const mkSrc = (
  type: ParsedSource['type'],
  url: string,
  ref?: string,
  subpath?: string,
  skillFilter?: string
): ParsedSource => ({
  type,
  url,
  ...(ref ? { ref } : {}),
  ...(subpath ? { subpath } : {}),
  ...(skillFilter ? { skillFilter } : {}),
});

export function getOwnerRepo(parsed: ParsedSource): string | null {
  if (parsed.type === 'local' || parsed.type === 'download') return null;
  const ssh = parsed.url.match(/^git@[^:]+:(.+)$/);
  const p = ssh
    ? ssh[1]!.replace(/\.git$/, '')
    : /^(ssh|https?):\/\//.test(parsed.url)
      ? tryUrl(parsed.url)
          ?.pathname.slice(1)
          .replace(/\.git$/, '')
      : null;
  return p?.includes('/') ? p : null;
}

export function parseOwnerRepo(ownerRepo: string): { owner: string; repo: string } | null {
  const m = ownerRepo.match(/^([^/]+)\/([^/]+)$/);
  return m ? { owner: m[1]!, repo: m[2]! } : null;
}

export async function fetchGitHubRepoInfo(owner: string, repo: string) {
  if (!GITHUB_FULL_NAME.test(`${owner}/${repo}`)) return null;
  const [{ fetchRepoInfo }, { getGitHubToken }] = await Promise.all([
    import('./blob.ts'),
    import('../lock/global.ts'),
  ]);
  return fetchRepoInfo(`${owner}/${repo}`, getGitHubToken);
}

export async function isRepoPrivate(owner: string, repo: string): Promise<boolean | null> {
  return (await fetchGitHubRepoInfo(owner, repo))?.private ?? null;
}

export function withCanonicalGitHubRepo(
  parsed: ParsedSource,
  fullName: string | null | undefined
): ParsedSource {
  return parsed.type !== 'github' || !fullName || getOwnerRepo(parsed) === fullName
    ? parsed
    : { ...parsed, url: `https://github.com/${fullName}.git` };
}

export function lookupGitHubRepo(parsed: ParsedSource) {
  const or = parsed.type === 'github' ? parseOwnerRepo(getOwnerRepo(parsed) ?? '') : null;
  return or ? fetchGitHubRepoInfo(or.owner, or.repo) : Promise.resolve(null);
}

export function sanitizeSubpath(subpath: string): string {
  if (subpath.replace(/\\/g, '/').split('/').includes('..'))
    throw diagnostics.SKILLS_UNSAFE_SUBPATH({ subpath });
  return subpath;
}

function splitWebUrl(input: string, requireScheme: boolean): WebUrl | null {
  const [, scheme, auth, path] = input.match(/^(?:(https?):\/\/)?([^/?#]*)([^?#]*)/i)!;
  if (!auth || (requireScheme && !scheme)) return null;
  const host = auth.replace(/^[^@]*@/, '').toLowerCase();
  return {
    origin: `${scheme?.toLowerCase() ?? 'https'}://${auth}`,
    host,
    hostname: host.replace(/:\d*$/, ''),
    segments: path!.split('/').filter(Boolean),
  };
}

const onHost = (input: string, host: string) => {
  const u = splitWebUrl(input, false);
  return u && (u.hostname === host || u.hostname === `www.${host}`) ? u : null;
};

const treeParts = (segs: string[]) => {
  const [ref, ...sub] = segs.map(dec);
  return { ref: ref!, subpath: sub.length ? sanitizeSubpath(sub.join('/')) : undefined };
};

function parseGitHubWeb(u: WebUrl, type: 'github' | 'git', fRef?: string, fSkill?: string) {
  const [owner, rawRepo, marker, ...rest] = u.segments;
  const repo = rawRepo?.replace(/\.git$/, '');
  if (!owner || !repo) return null;
  const t = marker === 'tree' && rest.length ? treeParts(rest) : undefined;
  const orig = type === 'github' ? 'https://github.com' : u.origin;
  return mkSrc(type, `${orig}/${owner}/${repo}.git`, t?.ref ?? fRef, t?.subpath, fSkill);
}

function parseGitLabWeb(u: WebUrl, anyPage: boolean, fRef?: string, fSkill?: string) {
  const dash = u.segments.indexOf('-');
  const repoSegs = dash < 0 ? u.segments : u.segments.slice(0, dash);
  const isTree = dash > 0 && u.segments[dash + 1] === 'tree' && u.segments.length > dash + 2;
  if (!isTree && !(anyPage && repoSegs.length >= 2)) return null;
  const t = isTree ? treeParts(u.segments.slice(dash + 2)) : undefined;
  const repoPath = repoSegs.join('/').replace(/\.git$/, '');
  return mkSrc('gitlab', `${u.origin}/${repoPath}.git`, t?.ref ?? fRef, t?.subpath, fSkill);
}

function matchMirrored(pathname: string) {
  const hm = pathname.match(
    /^(\/(?:.*?\/)?(?:https?:\/\/?)?(?:www\.)?(github|gitlab)\.com)(\/.*)$/i
  );
  if (!hm) return null;
  const rm =
    hm[2]!.toLowerCase() === 'github'
      ? hm[3]!.match(/^(\/[^/]+\/[^/]+?)(?:\.git)?(?:\/tree\/([^/]+)(?:\/(.+?))?)?\/?$/)
      : hm[3]!.match(
          /^(\/[^/]+(?:\/[^/]+)*?\/[^/]+?)(?:\.git)?(?:\/-\/tree\/([^/]+)(?:\/(.+?))?)?\/?$/
        );
  return rm ? { base: `${hm[1]}${rm[1]}`, ref: rm[2], subpath: rm[3] } : null;
}

function parseMirrored(input: string, fRef?: string, fSkill?: string) {
  const u = /^https?:\/\//i.test(input) ? tryUrl(input) : null;
  const m = u && matchMirrored(u.pathname);
  if (!u || !m) return null;
  u.pathname = `${m.base}.git`;
  u.search = u.hash = '';
  const sub = m.subpath ? sanitizeSubpath(dec(m.subpath)) : undefined;
  return mkSrc('git', u.toString(), m.ref ? dec(m.ref) : fRef, sub, fSkill);
}

function parseAzure(input: string, fRef?: string, fSkill?: string) {
  const u = /^https?:\/\//.test(input) ? tryUrl(input) : null;
  if (!u) return null;
  const segs = u.pathname.split('/').filter(Boolean);
  const gi = segs.indexOf('_git');
  const repo = gi >= 0 && gi < segs.length - 1 ? segs[gi + 1]!.replace(/\.git$/, '') : '';
  if (!repo) return null;
  const clonePath =
    '/' + [...segs.slice(0, gi), '_git', repo].map((s) => encodeURIComponent(dec(s))).join('/');
  const ref = /^(?:GB|GT)(.+)$/i.exec(u.searchParams.get('version') ?? '')?.[1] || fRef;
  const p = u.searchParams.get('path');
  return mkSrc(
    'git',
    `${u.protocol}//${u.host}${clonePath}`,
    ref,
    p ? sanitizeSubpath(p.replace(/^\/+/, '')) : undefined,
    fSkill
  );
}

const isLocalPath = (s: string) =>
  isAbsolute(s) ||
  /^(?:\.\.?$|\.\.?\/|[a-zA-Z]:[/\\])/.test(s) ||
  (sep === '\\' && /^\.\.?\\/.test(s));

function looksLikeGit(input: string): boolean {
  if (/^(?:github:|gitlab:|git@|(?:ssh|https?):\/\/.+\.git(?:$|[/?]))/i.test(input)) return true;
  if (/^https?:\/\//.test(input)) {
    const u = tryUrl(input);
    if (u) {
      const p = u.pathname;
      if (isGitHubHost(u.host))
        return /^\/[^/]+\/[^/]+(?:\.git)?(?:\/tree\/[^/]+(?:\/.*)?)?\/?$/.test(p);
      if (u.hostname === 'gitlab.com')
        return /^\/.+?\/[^/]+(?:\.git)?(?:\/-\/tree\/[^/]+(?:\/.*)?)?\/?$/.test(p);
      if (/^\/.+?\/-\/tree\/[^/]+(?:\/.*)?$/.test(p) || matchMirrored(p)) return true;
      const segs = p.split('/').filter(Boolean);
      const gi = segs.indexOf('_git');
      if (gi >= 0 && gi < segs.length - 1) return true;
    }
  }
  return (
    !input.includes(':') &&
    !/^[./]/.test(input) &&
    /^([^/]+)\/([^/]+)(?:\/(.+)|@(.+))?$/.test(input)
  );
}

function parseFrag(input: string) {
  const hi = input.indexOf('#');
  if (hi < 0) return { base: input };
  const [base, frag] = [input.slice(0, hi), input.slice(hi + 1)];
  if (!frag || !looksLikeGit(base)) return { base: input };
  const ai = frag.indexOf('@');
  if (ai < 0) return { base, ref: dec(frag) };
  const [ref, skill] = [frag.slice(0, ai), frag.slice(ai + 1)];
  return { base, ref: ref ? dec(ref) : undefined, skillFilter: skill ? dec(skill) : undefined };
}

function isHostedArtifact(input: string): boolean {
  const u = tryUrl(input);
  if (!u) return false;
  const host = u.hostname.toLowerCase();
  if (
    ['raw.githubusercontent.com', 'codeload.github.com', 'objects.githubusercontent.com'].includes(
      host
    )
  )
    return true;
  if (host === 'github.com')
    return /^\/[^/]+\/[^/]+\/(?:archive\/|raw\/|releases\/(?:download\/|latest\/download\/))/.test(
      u.pathname
    );
  return host === 'gitlab.com' && /\/-\/(?:archive|raw)\//.test(u.pathname);
}

function isWellKnown(input: string): boolean {
  if (!/^https?:\/\//.test(input) || input.endsWith('.git')) return false;
  const u = tryUrl(input);
  return !!u && !['github.com', 'gitlab.com', 'raw.githubusercontent.com'].includes(u.hostname);
}

const isBareDomain = (s: string) =>
  !/\.git$/i.test(s) &&
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.(?:[a-z]{2,}|xn--[a-z0-9-]{2,})(?::\d+)?$/i.test(
    s
  ) &&
  isWellKnown(`https://${s}`);

export function parseSource(
  input: string,
  options: { githubHost?: string; cwd?: string } = {}
): ParsedSource {
  if (isLocalPath(input)) {
    const localPath = resolve(options.cwd ?? process.cwd(), input);
    return { type: 'local', url: localPath, localPath };
  }

  const { base, ref: fRef, skillFilter: fSkill } = parseFrag(input);
  input = ALIASES[base] ?? base;

  const pfx = input.match(/^(github|gitlab):(.+)$/);
  if (pfx) {
    const next = pfx[1] === 'gitlab' ? `https://gitlab.com/${pfx[2]}` : pfx[2]!;
    const frag =
      !fRef && !fSkill
        ? ''
        : `#${fRef ? encodeURIComponent(fRef) : ''}${fSkill ? `@${encodeURIComponent(fSkill)}` : ''}`;
    return parseSource(`${next}${frag}`);
  }
  if (isHostedArtifact(input)) return { type: 'download', url: input };

  const ent = splitWebUrl(input, true);
  if (ent && ent.host !== 'github.com' && isGitHubHost(ent.host)) {
    const r = parseGitHubWeb(ent, 'git', fRef, fSkill);
    if (r) return r;
  }

  const ssh = input.match(/^git@([^:]+):([^/]+)\/([^/]+?)(?:\.git)?\/tree\/([^/]+)(?:\/(.+))?$/);
  if (ssh && isGitHubHost(ssh[1]!))
    return mkSrc(
      'git',
      `git@${ssh[1]}:${ssh[2]}/${ssh[3]}.git`,
      ssh[4],
      ssh[5] ? sanitizeSubpath(ssh[5]) : undefined,
      fSkill
    );

  const gh = onHost(input, 'github.com');
  const glCom = onHost(input, 'gitlab.com');
  const glUrl = glCom ? { ...glCom, origin: 'https://gitlab.com' } : splitWebUrl(input, true);
  const matched =
    (gh && parseGitHubWeb(gh, 'github', fRef, fSkill)) ||
    (glUrl && parseGitLabWeb(glUrl, !!glCom, fRef, fSkill)) ||
    parseMirrored(input, fRef, fSkill) ||
    parseAzure(input, fRef, fSkill);
  if (matched) return matched;

  const githubHost = options.githubHost ?? getGitHubHost();
  const shortType = githubHost === 'github.com' ? 'github' : 'git';
  if (!input.includes(':') && !/^[./]/.test(input)) {
    const at = input.match(/^([^/]+)\/([^/@]+)@(.+)$/);
    if (at) {
      const url = `https://${githubHost}/${at[1]}/${at[2]}.git`;
      const isPin =
        /^v?\d+(?:\.\d+)+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(at[3]!) ||
        isCommitSha(at[3]!);
      return !fRef && !fSkill && isPin
        ? { type: shortType, url, ref: at[3] }
        : mkSrc(shortType, url, fRef, undefined, fSkill || at[3]);
    }
    const sh = input.match(/^([^/]+)\/([^/]+)(?:\/(.+?))?\/?$/);
    if (sh)
      return {
        type: shortType,
        url: `https://${githubHost}/${sh[1]}/${sh[2]}.git`,
        ...(fRef ? { ref: fRef } : {}),
        subpath: sh[3] ? sanitizeSubpath(sh[3]) : sh[3],
        ...(fSkill ? { skillFilter: fSkill } : {}),
      };
  }

  if (isWellKnown(input)) return { type: 'well-known', url: input };
  if (
    isBareDomain(input) &&
    ![input, `${input}.git`].some((n) => {
      try {
        lstatSync(resolve(options.cwd ?? process.cwd(), n));
        return true;
      } catch {
        return false;
      }
    })
  )
    return { type: 'well-known', url: `https://${input}` };
  return mkSrc('git', input, fRef, undefined, fSkill);
}

export function parseAddSource(input: string): ParsedSource {
  const sel = input.match(/^(https?:\/\/[^#]+)#@(.*)$/s);
  if (sel) {
    const source = parseSource(sel[1]!);
    if (source.type === 'well-known') {
      const skillFilter = dec(sel[2]!);
      if (!skillFilter.trim() || /[\p{Cc}\u2028\u2029]/u.test(skillFilter)) {
        throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
          option: '#@skill',
          expected: 'a nonempty skill selector without control characters or line breaks',
        });
      }
      return { ...source, skillFilter };
    }
  }
  return parseSource(input);
}
