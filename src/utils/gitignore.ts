import { constants, existsSync, type Stats } from 'fs';
import { lstat, open, type FileHandle } from 'fs/promises';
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
  /** True for real dirs on disk (false for symlinks or unknown teammate paths). */
  isDir: boolean;
}

export interface UpdateSyncGitignoreResult {
  status: 'skipped' | 'unchanged' | 'created' | 'updated' | 'malformed' | 'unsafe';
  added: string[];
  removed: string[];
}

// Synthetic sibling name to probe whether a parent dir ignores siblings.
const PROBE_NAME = 'x7f3a9c2e';

const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = constants.O_NONBLOCK ?? 0;

function isNodeErrorCode(error: unknown, ...codes: string[]): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    codes.includes(String((error as { code?: unknown }).code))
  );
}

type RegularFileReadResult =
  { status: 'missing' } | { status: 'unsafe' } | { status: 'ok'; content: string };

/**
 * Read `filePath` only when it is a regular file (never following a symlink or
 * blocking on a FIFO/special file). Combines `lstat` (for Windows where
 * `O_NOFOLLOW` is unavailable), `O_NOFOLLOW` (for POSIX TOCTOU protection),
 * and `fstat` on the opened descriptor.
 */
async function readRegularFileIfExists(filePath: string): Promise<RegularFileReadResult> {
  let stats: Stats;
  try {
    stats = await lstat(filePath);
  } catch (error) {
    if (isNodeErrorCode(error, 'ENOENT')) return { status: 'missing' };
    throw error;
  }

  if (!stats.isFile()) {
    return { status: 'unsafe' };
  }

  let handle: FileHandle | undefined;
  try {
    handle = await open(filePath, constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const fdStats = await handle.stat();
    if (!fdStats.isFile()) {
      return { status: 'unsafe' };
    }
    const content = await handle.readFile({ encoding: 'utf-8' });
    return { status: 'ok', content };
  } catch (error) {
    if (isNodeErrorCode(error, 'ENOENT')) return { status: 'missing' };
    if (isNodeErrorCode(error, 'ELOOP', 'EMLINK', 'EISDIR')) return { status: 'unsafe' };
    throw error;
  } finally {
    await handle?.close();
  }
}

/**
 * Write `content` to `filePath` without following symlinks or writing to
 * non-regular files. Returns `false` when the target is a symlink or non-regular
 * file (including one swapped in between `lstat` and `open`).
 */
async function writeRegularFile(filePath: string, content: string): Promise<boolean> {
  try {
    const stats = await lstat(filePath);
    if (!stats.isFile()) {
      return false;
    }
  } catch (error) {
    if (!isNodeErrorCode(error, 'ENOENT')) {
      throw error;
    }
  }

  let handle: FileHandle | undefined;
  try {
    handle = await open(
      filePath,
      constants.O_WRONLY | constants.O_CREAT | O_NOFOLLOW | O_NONBLOCK,
      0o666
    );
    const fdStats = await handle.stat();
    if (!fdStats.isFile()) {
      return false;
    }
    await handle.truncate(0);
    await handle.writeFile(content, { encoding: 'utf-8' });
    return true;
  } catch (error) {
    if (isNodeErrorCode(error, 'ELOOP', 'EMLINK', 'EISDIR', 'ENXIO')) {
      return false;
    }
    throw error;
  } finally {
    await handle?.close();
  }
}

const toPosix = (filePath: string) => filePath.split(sep).join('/');
const compareLexicographically = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const stripSlashes = (value: string) => value.replace(/^\/+|\/+$/g, '');
/** True for a path that climbs out of its base directory (`..` or `../…`), not a name such as `..cache`. */
const isParentRelative = (relPath: string) =>
  relPath === '..' || relPath.startsWith('../') || relPath.startsWith(`..${sep}`);
const isRelativePathInside = (relPath: string) =>
  Boolean(relPath) && relPath !== '.' && !isParentRelative(relPath) && !isAbsolute(relPath);

const emptyGitignoreResult = (
  status: UpdateSyncGitignoreResult['status']
): UpdateSyncGitignoreResult => ({
  status,
  added: [],
  removed: [],
});

function trimTrailingBlankLines(lines: string[]): string[] {
  while (lines.length > 0 && !lines[lines.length - 1]!.trim()) {
    lines.pop();
  }
  return lines;
}

function addCandidate(candidates: Map<string, boolean>, relPath: string, isDir: boolean): void {
  const existing = candidates.get(relPath);
  candidates.set(relPath, existing === undefined ? isDir : existing && isDir);
}

/** Find repo root containing `.git` dir or worktree/submodule file. */
export function findGitRoot(cwd: string): string | null {
  let dir = resolve(cwd);
  while (true) {
    if (existsSync(join(dir, '.git'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function splitLines(content: string): { lines: string[]; eol: '\n' | '\r\n' } {
  const eol: '\n' | '\r\n' = content.includes('\r\n') ? '\r\n' : '\n';
  const normalized = content.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (normalized.endsWith('\n')) lines.pop();
  return { lines, eol };
}

export function findManagedBlock(lines: readonly string[]): ManagedBlock | 'malformed' | null {
  const startLine = lines.findIndex((line) => line.trim() === GITIGNORE_START_MARKER);
  if (startLine === -1) return null;
  const endLine = lines.findIndex(
    (line, index) => index > startLine && line.trim() === GITIGNORE_END_MARKER
  );
  if (endLine === -1) return 'malformed';
  const entries = lines
    .slice(startLine + 1, endLine)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
  return { startLine, endLine, entries };
}

export function stripManagedBlock(content: string): string {
  const { lines, eol } = splitLines(content);
  const block = findManagedBlock(lines);
  if (!block || block === 'malformed') return content;
  return [...lines.slice(0, block.startLine), ...lines.slice(block.endLine + 1)].join(eol);
}

/** Update managed `.gitignore` block preserving surrounding content and line endings; `null` if unchanged/malformed. */
export function updateManagedBlock(
  existingContent: string | null,
  entries: readonly string[]
): string | null {
  const sorted = [...new Set(entries)].sort(compareLexicographically);
  const managedBlock = [GITIGNORE_START_MARKER, ...sorted, GITIGNORE_END_MARKER];

  if (existingContent === null) {
    return sorted.length > 0 ? [...managedBlock, ''].join('\n') : null;
  }

  const { lines, eol } = splitLines(existingContent);
  const block = findManagedBlock(lines);
  if (block === 'malformed') return null;

  const formatLines = (outputLines: string[]) => outputLines.join(eol) + eol;

  if (block) {
    const before = lines.slice(0, block.startLine);
    const after = lines.slice(block.endLine + 1);
    if (sorted.length > 0) {
      return formatLines([...before, ...managedBlock, ...after]);
    }

    const hasBefore = before.some((line) => line.trim().length > 0);
    const hasAfter = after.some((line) => line.trim().length > 0);
    if (!hasBefore && !hasAfter) return '';
    if (!hasAfter) return formatLines(trimTrailingBlankLines(before));
    if (!hasBefore) {
      while (after.length > 0 && !after[0]!.trim()) after.shift();
      return formatLines(after);
    }
    if (!before[before.length - 1]!.trim() && !after[0]!.trim()) {
      after.shift();
    }
    return formatLines([...before, ...after]);
  }

  if (sorted.length === 0) return existingContent;
  const hasExistingContent = lines.some((line) => line.trim().length > 0);
  return formatLines(
    hasExistingContent ? [...trimTrailingBlankLines([...lines]), '', ...managedBlock] : managedBlock
  );
}

const escapeRegexChar = (char: string) => (/[\\^$.*+?()[\]{}|/]/.test(char) ? `\\${char}` : char);

function isUnescapedAt(str: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && str[i] === '\\'; i--) {
    backslashes++;
  }
  return backslashes % 2 === 0;
}

const escapeClassChar = (char: string) => (/[\\\]^-]/.test(char) ? `\\${char}` : char);

const POSIX_CLASSES = new Map([
  ['alnum', 'a-zA-Z0-9'],
  ['alpha', 'a-zA-Z'],
  ['blank', ' \\t'],
  ['cntrl', '\\x00-\\x1f\\x7f'],
  ['digit', '0-9'],
  ['graph', '\\x21-\\x7e'],
  ['lower', 'a-z'],
  ['print', '\\x20-\\x7e'],
  ['punct', '\\x21-\\x2f\\x3a-\\x40\\x5b-\\x60\\x7b-\\x7e'],
  ['space', ' \\t\\n\\r'],
  ['upper', 'A-Z'],
  ['xdigit', '0-9a-fA-F'],
]);

/** Convert gitignore bracket expression to RegExp (`null` if unclosed or unknown POSIX class); handles literal leading `]`, `\x`, `[:class:]`, and reversed ranges. */
function bracketToRegex(pattern: string, start: number): { regex: string; end: number } | null {
  const negated = pattern[start + 1] === '!' || pattern[start + 1] === '^';
  let cursor = start + 1 + (negated ? 1 : 0);
  let body = '';
  let nextClose = -1;

  for (let first = true; pattern[cursor] !== ']' || first; first = false) {
    if (cursor >= pattern.length) return null;

    // `[:name:]` ends at `:` followed by `]`.
    if (pattern.startsWith('[:', cursor)) {
      if (nextClose < cursor + 2) {
        nextClose = pattern.indexOf(']', cursor + 2);
        if (nextClose === -1) return null;
      }
      if (nextClose > cursor + 2 && pattern[nextClose - 1] === ':') {
        const named = POSIX_CLASSES.get(pattern.slice(cursor + 2, nextClose - 1));
        if (named === undefined) return null;
        body += named;
        cursor = nextClose + 1;
        continue;
      }
    }

    if (pattern[cursor] === '\\' && ++cursor >= pattern.length) return null;
    const low = pattern[cursor++]!;
    body += escapeClassChar(low);

    if (pattern[cursor] === '-' && cursor + 1 < pattern.length && pattern[cursor + 1] !== ']') {
      cursor++;
      if (pattern[cursor] === '\\' && ++cursor >= pattern.length) return null;
      const high = pattern[cursor++]!;
      if (low <= high) body += `-${escapeClassChar(high)}`;
    }
  }

  return { regex: `(?!/)[${negated ? '^' : ''}${body}]`, end: cursor + 1 };
}

function globToRegexBody(pattern: string): string | null {
  let result = '';
  let index = 0;

  while (index < pattern.length) {
    const atSegmentStart = index === 0 || pattern[index - 1] === '/';

    // gitignore(5) `**` rules.
    if (atSegmentStart && pattern.slice(index) === '**') {
      result += '.*';
      index += 2;
    } else if (atSegmentStart && pattern.startsWith('**/', index)) {
      result += '(?:.+/)?';
      index += 3;
    } else if (pattern.slice(index) === '/**') {
      result += '/.+';
      index += 3;
    } else if (pattern.startsWith('/**/', index)) {
      result += '(?:/|/.+/)';
      index += 4;
    } else if (pattern[index] === '\\') {
      index++;
      result += index < pattern.length ? escapeRegexChar(pattern[index++]!) : '\\\\';
    } else if (pattern[index] === '*') {
      result += '[^/]*';
      index++;
    } else if (pattern[index] === '?') {
      result += '[^/]';
      index++;
    } else if (pattern[index] === '[') {
      const bracket = bracketToRegex(pattern, index);
      if (bracket === null) return null;
      result += bracket.regex;
      index = bracket.end;
    } else {
      result += escapeRegexChar(pattern[index++]!);
    }
  }

  return result;
}

export function compileGitignoreRule(rawLine: string): GitignoreRule | null {
  const withoutCr = rawLine.replace(/\r$/, '');
  if (!withoutCr || withoutCr.startsWith('#')) return null;

  let end = withoutCr.length;
  while (end > 0 && withoutCr[end - 1] === ' ' && isUnescapedAt(withoutCr, end - 1)) {
    end--;
  }
  let line = withoutCr.slice(0, end);

  const negated = line.startsWith('!');
  if (negated) line = line.slice(1);

  const dirOnly = line.endsWith('/') && isUnescapedAt(line, line.length - 1);
  if (dirOnly) line = line.slice(0, -1);

  // Leading or interior `/` anchors to the `.gitignore` directory (gitignore(5)).
  const anchored = line.includes('/');
  if (line.startsWith('/')) line = line.slice(1);
  if (!line) return null;

  const body = globToRegexBody(line);
  if (body === null) return null;
  return {
    negated,
    dirOnly,
    regex: new RegExp(anchored ? `^${body}$` : `(?:^|/)${body}$`),
  };
}

export function parseGitignoreRules(content: string): GitignoreRule[] {
  return content
    .replace(/^\uFEFF/, '') // Git skips a leading UTF-8 BOM.
    .split('\n')
    .map(compileGitignoreRule)
    .filter((rule): rule is GitignoreRule => rule !== null);
}

type EvalState = 'ignored' | 'negated' | 'unmatched';

/** Check user `.gitignore` rules from `topDir` down to target parent, excluding our managed block. */
export class UserGitignoreChecker {
  private readonly topDir: string;
  private readonly resolvedCwd: string;
  private readonly cwdUserContent: string | null;
  private readonly rulesCache = new Map<string, GitignoreRule[]>();

  constructor(cwd: string, gitRoot: string | null, cwdGitignoreContent: string | null) {
    this.resolvedCwd = resolve(cwd);
    this.topDir = gitRoot ? resolve(gitRoot) : this.resolvedCwd;
    this.cwdUserContent =
      cwdGitignoreContent !== null ? stripManagedBlock(cwdGitignoreContent) : null;
  }

  private async getRulesForDir(dir: string): Promise<GitignoreRule[]> {
    const resolvedDir = resolve(dir);
    const cached = this.rulesCache.get(resolvedDir);
    if (cached) return cached;

    const content =
      resolvedDir === this.resolvedCwd
        ? this.cwdUserContent
        : await readRegularFileIfExists(join(resolvedDir, '.gitignore'))
            .then((result) => (result.status === 'ok' ? result.content : null))
            .catch(() => null);
    const rules = content ? parseGitignoreRules(content) : [];
    this.rulesCache.set(resolvedDir, rules);
    return rules;
  }

  private async evaluateAt(targetAbs: string, isDir: boolean, upToDir: string): Promise<EvalState> {
    const relFromTop = toPosix(relative(this.topDir, upToDir));
    const dirs = [this.topDir];
    if (relFromTop && relFromTop !== '.' && !isParentRelative(relFromTop)) {
      let current = this.topDir;
      for (const segment of relFromTop.split('/')) {
        current = join(current, segment);
        dirs.push(current);
      }
    }

    let state: EvalState = 'unmatched';
    for (const baseDir of dirs) {
      const rules = await this.getRulesForDir(baseDir);
      if (rules.length === 0) continue;
      const rel = toPosix(relative(baseDir, targetAbs));
      if (!rel || isParentRelative(rel)) continue;
      for (const rule of rules) {
        if ((!rule.dirOnly || isDir) && rule.regex.test(rel)) {
          state = rule.negated ? 'negated' : 'ignored';
        }
      }
    }
    return state;
  }

  private async evaluatePath(relPath: string, isDir: boolean): Promise<EvalState> {
    const targetAbs = resolve(this.resolvedCwd, relPath);
    const relFromTop = toPosix(relative(this.topDir, targetAbs));
    if (!relFromTop || isParentRelative(relFromTop)) return 'unmatched';

    // Git prunes ignored ancestor directories top-down.
    let current = this.topDir;
    for (const segment of relFromTop.split('/').slice(0, -1)) {
      const parentDir = current;
      current = join(current, segment);
      if ((await this.evaluateAt(current, true, parentDir)) === 'ignored') {
        return 'ignored';
      }
    }

    return this.evaluateAt(targetAbs, isDir, dirname(targetAbs));
  }

  async isPathIgnored(relPath: string, isDir: boolean): Promise<boolean> {
    return (await this.evaluatePath(relPath, isDir)) === 'ignored';
  }

  /** True if `relPath` is ignored by user rules, or negated inside an ignored target folder (e.g. `.agents/skills/*` + `!.agents/skills/<skill>`). */
  async isCoveredByUserRules(relPath: string, isDir: boolean): Promise<boolean> {
    const state = await this.evaluatePath(relPath, isDir);
    if (state === 'ignored') return true;
    if (state !== 'negated') return false;

    const parentDir = posix.dirname(relPath);
    if (!parentDir || parentDir === '.') return false;
    return (await this.evaluatePath(posix.join(parentDir, PROBE_NAME), isDir)) === 'ignored';
  }
}

/** Anchor relative POSIX path at `cwd` without trailing slash (matches symlinks and dirs). */
export function formatGitignoreEntry(relPath: string): string {
  return `/${stripSlashes(relPath)}`;
}

export function parseManagedEntryPath(entry: string): string {
  return stripSlashes(entry.trim());
}

/** True if an ancestor dir between `cwd` and `dest` is a symlink (git tracks the link, not children). */
export async function hasSymlinkParentDir(dest: string, cwd: string): Promise<boolean> {
  const relParent = relative(cwd, dirname(dest));
  if (!isRelativePathInside(relParent)) return false;

  let current = resolve(cwd);
  for (const segment of relParent.split(sep)) {
    current = join(current, segment);
    const stats = await lstat(current).catch(() => null);
    if (stats?.isSymbolicLink()) return true;
  }
  return false;
}

export async function collectInstalledPathsForGitignore(
  cwd: string,
  paths: readonly string[]
): Promise<SyncedSkillPath[]> {
  const candidatesByRelPath = new Map<string, boolean>();
  for (const dest of new Set(paths)) {
    const rel = relative(cwd, dest);
    if (!isRelativePathInside(rel)) continue;
    const stats = await lstat(dest).catch(() => null);
    if (stats && !(await hasSymlinkParentDir(dest, cwd))) {
      addCandidate(candidatesByRelPath, toPosix(rel), stats.isDirectory());
    }
  }
  return [...candidatesByRelPath.entries()].map(([relPath, isDir]) => ({ relPath, isDir }));
}

async function reconcileManagedGitignore(options: {
  cwd: string;
  paths: readonly SyncedSkillPath[];
  decidePreviousEntry: (normalizedPath: string, stats: Stats | null) => boolean | null;
  dryRun?: boolean;
  skipWhenNoGitOrFile?: boolean;
}): Promise<UpdateSyncGitignoreResult> {
  const { cwd, paths, decidePreviousEntry, dryRun = false, skipWhenNoGitOrFile = false } = options;
  const gitignorePath = join(cwd, '.gitignore');
  const gitRoot = findGitRoot(cwd);

  const existingRead = await readRegularFileIfExists(gitignorePath);
  if (existingRead.status === 'unsafe') {
    return emptyGitignoreResult('unsafe');
  }
  const existingContent = existingRead.status === 'ok' ? existingRead.content : null;

  if (skipWhenNoGitOrFile && gitRoot === null && existingContent === null) {
    return emptyGitignoreResult('skipped');
  }

  const block =
    existingContent !== null ? findManagedBlock(splitLines(existingContent).lines) : null;
  if (block === 'malformed') {
    return emptyGitignoreResult('malformed');
  }

  const previousEntries = block?.entries ?? [];
  const candidates = new Map<string, boolean>();

  for (const { relPath, isDir } of paths) {
    const normalized = parseManagedEntryPath(relPath);
    if (normalized) addCandidate(candidates, normalized, isDir);
  }

  for (const entry of previousEntries) {
    const normalized = parseManagedEntryPath(entry);
    if (!normalized || candidates.has(normalized)) continue;
    const stats = await lstat(resolve(cwd, normalized)).catch(() => null);
    const keepAsDir = decidePreviousEntry(normalized, stats);
    if (keepAsDir !== null) {
      candidates.set(normalized, keepAsDir);
    }
  }

  const checker = new UserGitignoreChecker(cwd, gitRoot, existingContent);
  const desiredEntries: string[] = [];
  for (const [relPath, isDir] of candidates) {
    if (!(await checker.isCoveredByUserRules(relPath, isDir))) {
      desiredEntries.push(formatGitignoreEntry(relPath));
    }
  }
  desiredEntries.sort(compareLexicographically);

  const nextContent = updateManagedBlock(existingContent, desiredEntries);
  if (nextContent === null || nextContent === existingContent) {
    return emptyGitignoreResult('unchanged');
  }

  if (!dryRun) {
    const wrote = await writeRegularFile(gitignorePath, nextContent);
    if (!wrote) {
      return emptyGitignoreResult('unsafe');
    }
  }

  const previousSet = new Set(previousEntries);
  const nextSet = new Set(desiredEntries);
  return {
    status: existingContent === null ? 'created' : 'updated',
    added: desiredEntries.filter((entry) => !previousSet.has(entry)),
    removed: previousEntries.filter((entry) => !nextSet.has(entry)),
  };
}

/** Add installed paths to the managed `.gitignore` block, skipping paths covered by user rules. */
export function addPathsToGitignore(options: {
  cwd: string;
  paths: readonly SyncedSkillPath[];
}): Promise<UpdateSyncGitignoreResult> {
  if (options.paths.length === 0) {
    return Promise.resolve(emptyGitignoreResult('unchanged'));
  }

  return reconcileManagedGitignore({
    cwd: options.cwd,
    paths: options.paths,
    decidePreviousEntry: (_normalizedPath, stats) => stats?.isDirectory() ?? false,
  });
}

export function updateSyncGitignore(options: {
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
  if (options.mode === 'never' || (options.mode === 'auto' && options.frozen)) {
    return Promise.resolve(emptyGitignoreResult('skipped'));
  }

  return reconcileManagedGitignore({
    cwd: options.cwd,
    paths: options.syncedPaths,
    dryRun: options.dryRun,
    skipWhenNoGitOrFile: options.mode === 'auto',
    decidePreviousEntry: (normalizedPath, stats) => {
      // Preserve entries outside known skills dirs (e.g. Eve subagents).
      if (!options.knownSkillsDirs.has(posix.dirname(normalizedPath))) {
        return stats?.isDirectory() ?? false;
      }

      if (stats) {
        // In dry-run, drop paths scheduled for pruning even though they remain on disk.
        if (options.dryRun && options.prunedPaths?.has(normalizedPath)) {
          return null;
        }
        return stats.isDirectory();
      }

      // Keep missing-on-disk teammate entries for active or preserved skills.
      const skillName = posix.basename(normalizedPath);
      const isStillRelevant =
        options.activeSkillNames.has(skillName) ||
        Boolean(options.preservedSkillNames?.has(skillName));
      return isStillRelevant ? false : null;
    },
  });
}
