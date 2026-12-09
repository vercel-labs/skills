import { existsSync, type Stats } from 'fs';
import { lstat, readFile, writeFile } from 'fs/promises';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'path';

export const GITIGNORE_START_MARKER = '# skills:start';
export const GITIGNORE_END_MARKER = '# skills:end';
export type GitignoreMode = 'auto' | 'always' | 'never';
export interface ManagedBlock {
  startLine: number;
  endLine: number;
  entries: string[];
}
export interface GitignoreRule {
  negated: boolean;
  dirOnly: boolean;
  regex: RegExp;
}
export interface SyncedSkillPath {
  relPath: string;
  isDir: boolean;
}
export interface UpdateSyncGitignoreResult {
  status: 'skipped' | 'unchanged' | 'created' | 'updated' | 'malformed';
  added: string[];
  removed: string[];
}

const PROBE_NAME = 'x7f3a9c2e';
const toPosix = (p: string) => p.split(sep).join('/');
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const stripS = (s: string) => s.replace(/^\/+|\/+$/g, '');
const isInsideRel = (r: string) => !!r && r !== '.' && !r.startsWith('..') && !isAbsolute(r);
const emptyRes = (status: UpdateSyncGitignoreResult['status']): UpdateSyncGitignoreResult => ({
  status,
  added: [],
  removed: [],
});
const trimBlankEnd = (a: string[]) => {
  while (a.length && !a.at(-1)!.trim()) a.pop();
  return a;
};
const addCand = (m: Map<string, boolean>, p: string, d: boolean) =>
  m.set(p, m.has(p) ? m.get(p)! && d : d);

export function findGitRoot(cwd: string): string | null {
  for (let d = resolve(cwd); ; d = dirname(d)) {
    if (existsSync(join(d, '.git'))) return d;
    if (dirname(d) === d) return null;
  }
}
function splitLines(c: string): { lines: string[]; eol: '\n' | '\r\n' } {
  const eol: '\n' | '\r\n' = c.includes('\r\n') ? '\r\n' : '\n',
    norm = c.replace(/\r\n/g, '\n');
  const lines = norm.split('\n');
  if (norm.endsWith('\n')) lines.pop();
  return { lines, eol };
}
export function findManagedBlock(lines: readonly string[]): ManagedBlock | 'malformed' | null {
  const startLine = lines.findIndex((l) => l.trim() === GITIGNORE_START_MARKER);
  if (startLine === -1) return null;
  const endLine = lines.findIndex((l, i) => i > startLine && l.trim() === GITIGNORE_END_MARKER);
  if (endLine === -1) return 'malformed';
  const entries = lines
    .slice(startLine + 1, endLine)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  return { startLine, endLine, entries };
}
export function stripManagedBlock(content: string): string {
  const { lines, eol } = splitLines(content),
    b = findManagedBlock(lines);
  return !b || b === 'malformed'
    ? content
    : [...lines.slice(0, b.startLine), ...lines.slice(b.endLine + 1)].join(eol);
}
export function updateManagedBlock(
  existing: string | null,
  entries: readonly string[]
): string | null {
  const sorted = [...new Set(entries)].sort(cmp),
    blk = [GITIGNORE_START_MARKER, ...sorted, GITIGNORE_END_MARKER];
  if (existing === null) return sorted.length ? [...blk, ''].join('\n') : null;
  const { lines, eol } = splitLines(existing),
    block = findManagedBlock(lines);
  if (block === 'malformed') return null;
  const out = (a: string[]) => a.join(eol) + eol;
  if (block) {
    const before = lines.slice(0, block.startLine),
      after = lines.slice(block.endLine + 1);
    if (sorted.length) return out([...before, ...blk, ...after]);
    const hasB = before.some((l) => l.trim()),
      hasA = after.some((l) => l.trim());
    if (!hasB && !hasA) return '';
    if (!hasA) return out(trimBlankEnd(before));
    if (!hasB) {
      while (after.length && !after[0]!.trim()) after.shift();
      return out(after);
    }
    if (!before.at(-1)!.trim() && !after[0]!.trim()) after.shift();
    return out([...before, ...after]);
  }
  if (!sorted.length) return existing;
  return out(lines.some((l) => l.trim()) ? [...trimBlankEnd([...lines]), '', ...blk] : blk);
}

const escRe = (ch: string) => (/[\\^$.*+?()[\]{}|/]/.test(ch) ? `\\${ch}` : ch);
const isUnescapedAt = (s: string, idx: number): boolean => {
  let bs = 0;
  for (let i = idx - 1; i >= 0 && s[i] === '\\'; i--) bs++;
  return bs % 2 === 0;
};
function globToRegexBody(p: string): string {
  let out = '';
  for (let i = 0; i < p.length;) {
    const b = i === 0 || p[i - 1] === '/';
    if (b && p.slice(i) === '**') ((out += '.*'), (i += 2));
    else if (b && p.startsWith('**/', i)) ((out += '(?:.+/)?'), (i += 3));
    else if (p.slice(i) === '/**') ((out += '/.+'), (i += 3));
    else if (p.startsWith('/**/', i)) ((out += '(?:/|/.+/)'), (i += 4));
    else if (p[i] === '\\') out += ++i < p.length ? escRe(p[i++]!) : '\\\\';
    else if (p[i] === '*' || p[i] === '?') out += p[i++] === '*' ? '[^/]*' : '[^/]';
    else if (p[i] === '[') {
      const neg = p[i + 1] === '!' || p[i + 1] === '^';
      let j = i + 1 + +neg,
        c = -1;
      if (p[j] === ']') j++;
      for (; j < p.length && c === -1; j++)
        p[j] === '\\' && j + 1 < p.length ? j++ : p[j] === ']' && (c = j);
      if (c === -1) ((out += '\\['), i++);
      else {
        const inn = p.slice(i + 1 + +neg, c).replace(/\//g, '\\/');
        out += neg ? `(?!/)(?:[^${inn}])` : `(?!/)[${inn}]`;
        i = c + 1;
      }
    } else out += escRe(p[i++]!);
  }
  return out;
}
export function compileGitignoreRule(rawLine: string): GitignoreRule | null {
  const s = rawLine.replace(/\r$/, '');
  if (!s || s.startsWith('#')) return null;
  let end = s.length;
  while (end > 0 && s[end - 1] === ' ' && isUnescapedAt(s, end - 1)) end--;
  let line = s.slice(0, end);
  const negated = line.startsWith('!');
  if (negated) line = line.slice(1);
  const dirOnly = line.endsWith('/') && isUnescapedAt(line, line.length - 1);
  if (dirOnly) line = line.slice(0, -1);
  const anchored = line.includes('/');
  if (line.startsWith('/')) line = line.slice(1);
  if (!line) return null;
  const body = globToRegexBody(line);
  return { negated, dirOnly, regex: new RegExp(anchored ? `^${body}$` : `(?:^|/)${body}$`) };
}
export const parseGitignoreRules = (c: string): GitignoreRule[] =>
  c
    .split('\n')
    .map(compileGitignoreRule)
    .filter((r): r is GitignoreRule => r !== null);

type EvalState = 'ignored' | 'negated' | 'unmatched';
export class UserGitignoreChecker {
  private readonly topDir: string;
  private readonly cwdRes: string;
  private readonly cwdUser: string | null;
  private readonly cache = new Map<string, GitignoreRule[]>();
  constructor(cwd: string, gitRoot: string | null, cwdContent: string | null) {
    this.cwdRes = resolve(cwd);
    this.topDir = gitRoot ? resolve(gitRoot) : this.cwdRes;
    this.cwdUser = cwdContent !== null ? stripManagedBlock(cwdContent) : null;
  }
  private async rulesFor(dir: string): Promise<GitignoreRule[]> {
    const res = resolve(dir);
    let rules = this.cache.get(res);
    if (!rules) {
      const c =
        res === this.cwdRes
          ? this.cwdUser
          : await readFile(join(res, '.gitignore'), 'utf-8').catch(() => null);
      this.cache.set(res, (rules = c ? parseGitignoreRules(c) : []));
    }
    return rules;
  }
  private async evalAt(abs: string, isDir: boolean, upTo: string): Promise<EvalState> {
    const relTop = toPosix(relative(this.topDir, upTo)),
      dirs = [this.topDir];
    if (relTop && relTop !== '.' && !relTop.startsWith('..')) {
      let cur = this.topDir;
      for (const seg of relTop.split('/')) dirs.push((cur = join(cur, seg)));
    }
    let state: EvalState = 'unmatched';
    for (const base of dirs) {
      const rules = await this.rulesFor(base);
      const rel = rules.length ? toPosix(relative(base, abs)) : '';
      if (!rel || rel.startsWith('..')) continue;
      for (const r of rules)
        if ((!r.dirOnly || isDir) && r.regex.test(rel)) state = r.negated ? 'negated' : 'ignored';
    }
    return state;
  }
  private async evalPath(relPath: string, isDir: boolean): Promise<EvalState> {
    const abs = resolve(this.cwdRes, relPath),
      relTop = toPosix(relative(this.topDir, abs));
    if (!relTop || relTop.startsWith('..')) return 'unmatched';
    let cur = this.topDir;
    for (const seg of relTop.split('/').slice(0, -1)) {
      const parent = cur;
      if ((await this.evalAt((cur = join(cur, seg)), true, parent)) === 'ignored') return 'ignored';
    }
    return this.evalAt(abs, isDir, dirname(abs));
  }
  async isPathIgnored(relPath: string, isDir: boolean): Promise<boolean> {
    return (await this.evalPath(relPath, isDir)) === 'ignored';
  }
  async isCoveredByUserRules(relPath: string, isDir: boolean): Promise<boolean> {
    const st = await this.evalPath(relPath, isDir);
    if (st === 'ignored') return true;
    const parent = st === 'negated' ? posix.dirname(relPath) : '';
    return (
      !!parent &&
      parent !== '.' &&
      (await this.evalPath(posix.join(parent, PROBE_NAME), isDir)) === 'ignored'
    );
  }
}

export const formatGitignoreEntry = (p: string) => `/${stripS(p)}`;
export const parseManagedEntryPath = (e: string) => stripS(e.trim());

export async function hasSymlinkParentDir(dest: string, cwd: string): Promise<boolean> {
  const relParent = relative(cwd, dirname(dest));
  if (!isInsideRel(relParent)) return false;
  let cur = resolve(cwd);
  for (const seg of relParent.split(sep)) {
    if ((await lstat((cur = join(cur, seg))).catch(() => null))?.isSymbolicLink()) return true;
  }
  return false;
}
export async function collectInstalledPathsForGitignore(
  cwd: string,
  paths: readonly string[]
): Promise<SyncedSkillPath[]> {
  const byRel = new Map<string, boolean>();
  for (const dest of new Set(paths)) {
    const rel = relative(cwd, dest);
    const st = isInsideRel(rel) ? await lstat(dest).catch(() => null) : null;
    if (st && !(await hasSymlinkParentDir(dest, cwd)))
      addCand(byRel, toPosix(rel), st.isDirectory());
  }
  return [...byRel.entries()].map(([relPath, isDir]) => ({ relPath, isDir }));
}

async function reconcile(
  cwd: string,
  paths: readonly SyncedSkillPath[],
  keepPrev: (norm: string, st: Stats | null) => boolean | null,
  dryRun = false,
  skipAuto = false
): Promise<UpdateSyncGitignoreResult> {
  const giPath = join(cwd, '.gitignore'),
    gitRoot = findGitRoot(cwd);
  const existing = await readFile(giPath, 'utf-8').catch((e: { code?: string }) => {
    if (e?.code === 'ENOENT') return null;
    throw e;
  });
  if (skipAuto && gitRoot === null && existing === null) return emptyRes('skipped');
  const block = existing !== null ? findManagedBlock(splitLines(existing).lines) : null;
  if (block === 'malformed') return emptyRes('malformed');
  const prev = block?.entries ?? [],
    cands = new Map<string, boolean>();
  for (const { relPath, isDir } of paths) {
    const norm = parseManagedEntryPath(relPath);
    if (norm) addCand(cands, norm, isDir);
  }
  for (const e of prev) {
    const norm = parseManagedEntryPath(e);
    if (!norm || cands.has(norm)) continue;
    const isDir = keepPrev(norm, await lstat(resolve(cwd, norm)).catch(() => null));
    if (isDir !== null) cands.set(norm, isDir);
  }
  const checker = new UserGitignoreChecker(cwd, gitRoot, existing),
    desired: string[] = [];
  for (const [p, d] of cands)
    if (!(await checker.isCoveredByUserRules(p, d))) desired.push(formatGitignoreEntry(p));
  desired.sort(cmp);
  const next = updateManagedBlock(existing, desired);
  if (next === null || next === existing) return emptyRes('unchanged');
  if (!dryRun) await writeFile(giPath, next, 'utf-8');
  const prevSet = new Set(prev),
    nextSet = new Set(desired);
  return {
    status: existing === null ? 'created' : 'updated',
    added: desired.filter((e) => !prevSet.has(e)),
    removed: prev.filter((e) => !nextSet.has(e)),
  };
}

export const addPathsToGitignore = (o: {
  cwd: string;
  paths: readonly SyncedSkillPath[];
}): Promise<UpdateSyncGitignoreResult> =>
  o.paths.length
    ? reconcile(o.cwd, o.paths, (_n, st) => st?.isDirectory() ?? false)
    : Promise.resolve(emptyRes('unchanged'));

export function updateSyncGitignore(o: {
  cwd: string;
  mode: GitignoreMode;
  frozen: boolean;
  dryRun: boolean;
  syncedPaths: readonly SyncedSkillPath[];
  activeSkillNames: ReadonlySet<string>;
  preservedSkillNames?: ReadonlySet<string>;
  prunedPaths?: ReadonlySet<string>;
  knownSkillsDirs: ReadonlySet<string>;
}): Promise<UpdateSyncGitignoreResult> {
  if (o.mode === 'never' || (o.mode === 'auto' && o.frozen))
    return Promise.resolve(emptyRes('skipped'));
  return reconcile(
    o.cwd,
    o.syncedPaths,
    (norm, st) =>
      !o.knownSkillsDirs.has(posix.dirname(norm))
        ? (st?.isDirectory() ?? false)
        : st
          ? o.dryRun && o.prunedPaths?.has(norm)
            ? null
            : st.isDirectory()
          : o.activeSkillNames.has(posix.basename(norm)) ||
              o.preservedSkillNames?.has(posix.basename(norm))
            ? false
            : null,
    o.dryRun,
    o.mode === 'auto'
  );
}
