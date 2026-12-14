import { existsSync, type Stats } from 'fs';
import { lstat, readFile, writeFile } from 'fs/promises';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'path';

export const GITIGNORE_START_MARKER = '# skills:start';
export const GITIGNORE_END_MARKER = '# skills:end';
export type GitignoreMode = 'auto' | 'always' | 'never';

export interface ManagedBlock {
  /** 0-based line index of GITIGNORE_START_MARKER */
  startLine: number;
  /** 0-based line index of GITIGNORE_END_MARKER */
  endLine: number;
  /** Entries inside the managed block (trimmed, non-empty, non-comment lines) */
  entries: string[];
}

export interface GitignoreRule {
  negated: boolean;
  dirOnly: boolean;
  regex: RegExp;
}

export interface SyncedSkillPath {
  /** POSIX path relative to cwd, without leading or trailing slash (e.g. `.agents/skills/helper`). */
  relPath: string;
  /** Whether the path is a real directory on disk (false for symlinks or unknown teammate paths). */
  isDir: boolean;
}

export interface UpdateSyncGitignoreResult {
  status: 'skipped' | 'unchanged' | 'created' | 'updated' | 'malformed';
  added: string[];
  removed: string[];
}

// Synthetic sibling name used to probe whether a negated path sits inside an ignored parent dir.
const PROBE_NAME = 'x7f3a9c2e';

const toPosix = (filePath: string) => filePath.split(sep).join('/');
const compareLexicographically = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const stripSlashes = (value: string) => value.replace(/^\/+|\/+$/g, '');
const isRelativePathInside = (relPath: string) =>
  Boolean(relPath) && relPath !== '.' && !relPath.startsWith('..') && !isAbsolute(relPath);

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

// Prefer `false` (symlink/conservative) if seen with both values; in practice each path appears once.
function addCandidate(candidates: Map<string, boolean>, relPath: string, isDir: boolean): void {
  const existing = candidates.get(relPath);
  candidates.set(relPath, existing === undefined ? isDir : existing && isDir);
}

/**
 * Walk up from `cwd` looking for `.git` (a directory in standard repos or a file
 * in worktrees/submodules). Returns the repository root or `null`.
 */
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

/**
 * Locate the `# skills:start` ... `# skills:end` managed section in `lines`.
 * Returns `'malformed'` if a start marker has no matching end marker after it.
 */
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

/**
 * Return `.gitignore` content with our managed block removed so user rules can
 * be evaluated without matching entries that `skills` itself wrote.
 */
export function stripManagedBlock(content: string): string {
  const { lines, eol } = splitLines(content);
  const block = findManagedBlock(lines);
  if (!block || block === 'malformed') return content;
  return [...lines.slice(0, block.startLine), ...lines.slice(block.endLine + 1)].join(eol);
}

/**
 * Compute updated `.gitignore` content for `entries`.
 * - Returns `null` when no `.gitignore` exists and `entries` is empty, or when
 *   an existing `# skills:start` marker has no matching `# skills:end`.
 * - Preserves existing line endings and content outside the managed block.
 */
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

    // Remove the managed block and clean up adjacent separator blank lines.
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

  // No managed block exists yet.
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

// The ASCII-only named classes git accepts inside a bracket expression.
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

/**
 * Convert the bracket expression starting at `start` into a RegExp fragment,
 * or `null` when it is unclosed or names an unknown POSIX class (both of which
 * cause git to reject the whole pattern). Its body is re-emitted item by item
 * because glob and RegExp classes disagree: a leading `]` is literal, `\x` is
 * always the literal `x`, `[:name:]` is a named class, and a range that runs
 * backwards matches only its first character instead of being an error.
 */
function bracketToRegex(pattern: string, start: number): { regex: string; end: number } | null {
  const negated = pattern[start + 1] === '!' || pattern[start + 1] === '^';
  let cursor = start + 1 + (negated ? 1 : 0);
  let body = '';
  let nextClose = -1;

  for (let first = true; pattern[cursor] !== ']' || first; first = false) {
    if (cursor >= pattern.length) return null;

    // `[:name:]` runs up to the next `]`, which must directly follow a `:`.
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

/**
 * Convert a single gitignore pattern (after `!`, trailing `/`, and leading `/`
 * stripping) into a RegExp body matching POSIX paths, or `null` if an invalid
 * bracket expression makes the pattern unmatchable.
 */
function globToRegexBody(pattern: string): string | null {
  let result = '';
  let index = 0;

  while (index < pattern.length) {
    const atSegmentStart = index === 0 || pattern[index - 1] === '/';

    // Handle `/**/`, `/**`, `**/`, and standalone `**` per gitignore(5).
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

/** Compile a single `.gitignore` line into a rule, or `null` for comments, blank lines, or unmatchable patterns. */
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

  // Per gitignore(5): a slash at the beginning or middle anchors the pattern
  // to the directory containing the `.gitignore` file.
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

/** Parse all active rules from `.gitignore` file text. */
export function parseGitignoreRules(content: string): GitignoreRule[] {
  return content
    .split('\n')
    .map(compileGitignoreRule)
    .filter((rule): rule is GitignoreRule => rule !== null);
}

type EvalState = 'ignored' | 'negated' | 'unmatched';

/**
 * Evaluate whether paths under `cwd` are ignored by `.gitignore` files belonging
 * to the repository (from `topDir` down to each target's parent directory),
 * excluding our managed block in `cwd/.gitignore`.
 */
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
        : await readFile(join(resolvedDir, '.gitignore'), 'utf-8').catch(() => null);
    const rules = content ? parseGitignoreRules(content) : [];
    this.rulesCache.set(resolvedDir, rules);
    return rules;
  }

  private async evaluateAt(targetAbs: string, isDir: boolean, upToDir: string): Promise<EvalState> {
    const relFromTop = toPosix(relative(this.topDir, upToDir));
    const dirs = [this.topDir];
    if (relFromTop && relFromTop !== '.' && !relFromTop.startsWith('..')) {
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
      if (!rel || rel.startsWith('..')) continue;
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
    if (!relFromTop || relFromTop.startsWith('..')) return 'unmatched';

    // 1. Check every ancestor directory from top to bottom. If any ancestor is
    //    ignored, git will not descend into it, so the target is ignored.
    let current = this.topDir;
    for (const segment of relFromTop.split('/').slice(0, -1)) {
      const parentDir = current;
      current = join(current, segment);
      if ((await this.evaluateAt(current, true, parentDir)) === 'ignored') {
        return 'ignored';
      }
    }

    // 2. Check the target path itself against rules from topDir down to its parent.
    return this.evaluateAt(targetAbs, isDir, dirname(targetAbs));
  }

  /**
   * Check whether `relPath` (POSIX path relative to `cwd`) is ignored by user
   * `.gitignore` rules, following git's top-down directory-pruning semantics.
   */
  async isPathIgnored(relPath: string, isDir: boolean): Promise<boolean> {
    return (await this.evaluatePath(relPath, isDir)) === 'ignored';
  }

  /**
   * Check whether a synced skill path (`<dir>/<skill>`) is already covered by
   * user `.gitignore` rules — either directly ignored, or explicitly negated
   * inside an already-ignored target folder (e.g. `.agents/skills/*` with
   * `!.agents/skills/<skill>`).
   */
  async isCoveredByUserRules(relPath: string, isDir: boolean): Promise<boolean> {
    const state = await this.evaluatePath(relPath, isDir);
    if (state === 'ignored') return true;
    if (state !== 'negated') return false;

    const parentDir = posix.dirname(relPath);
    if (!parentDir || parentDir === '.') return false;
    return (await this.evaluatePath(posix.join(parentDir, PROBE_NAME), isDir)) === 'ignored';
  }
}

/**
 * Normalize a relative POSIX path into a `.gitignore` entry anchored at `cwd`,
 * without a trailing slash so git ignores both symlinks and directories.
 */
export function formatGitignoreEntry(relPath: string): string {
  return `/${stripSlashes(relPath)}`;
}

/**
 * Extract the relative POSIX path (without leading/trailing slashes) from an
 * entry inside our managed block.
 */
export function parseManagedEntryPath(entry: string): string {
  return stripSlashes(entry.trim());
}

/**
 * Whether any directory between `cwd` and `dirname(dest)` is itself a symlink
 * (e.g. `.claude/skills -> ../.agents/skills`). Git tracks the directory symlink
 * itself rather than paths beneath it, so entries beneath it do not belong in `.gitignore`.
 */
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

/**
 * Inspect absolute paths written inside `cwd` and return normalized POSIX entries
 * for paths that actually exist on disk and do not sit beneath a symlinked parent.
 */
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
  /** Return whether to keep a previously managed entry (as `isDir` boolean), or `null` to drop it. */
  decidePreviousEntry: (normalizedPath: string, stats: Stats | null) => boolean | null;
  dryRun?: boolean;
  skipWhenNoGitOrFile?: boolean;
}): Promise<UpdateSyncGitignoreResult> {
  const { cwd, paths, decidePreviousEntry, dryRun = false, skipWhenNoGitOrFile = false } = options;
  const gitignorePath = join(cwd, '.gitignore');
  const gitRoot = findGitRoot(cwd);

  const existingContent = await readFile(gitignorePath, 'utf-8').catch(
    (error: { code?: string }) => {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  );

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
    await writeFile(gitignorePath, nextContent, 'utf-8');
  }

  const previousSet = new Set(previousEntries);
  const nextSet = new Set(desiredEntries);
  return {
    status: existingContent === null ? 'created' : 'updated',
    added: desiredEntries.filter((entry) => !previousSet.has(entry)),
    removed: previousEntries.filter((entry) => !nextSet.has(entry)),
  };
}

/**
 * Add installed skill paths (e.g. from `skills add --gitignore`) into the
 * `# skills:start` / `# skills:end` managed section of `cwd/.gitignore`,
 * preserving existing managed entries and skipping any path whose target folder
 * is already ignored by user `.gitignore` rules.
 */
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

/** Reconcile `cwd/.gitignore` with the current set of synced skill paths. */
export function updateSyncGitignore(options: {
  cwd: string;
  mode: GitignoreMode;
  frozen: boolean;
  dryRun: boolean;
  /** Synced skill paths currently present (or planned under --dry-run) on disk. */
  syncedPaths: readonly SyncedSkillPath[];
  /** Active sanitized skill names owned by sync (used to preserve teammate agent entries). */
  activeSkillNames: ReadonlySet<string>;
  /**
   * Skill names installed outside sync (e.g. `skills add --gitignore`) whose
   * existing entries in the managed block should be preserved.
   */
  preservedSkillNames?: ReadonlySet<string>;
  /** Exact relative POSIX paths proven sync-owned and scheduled for pruning (for `--dry-run`). */
  prunedPaths?: ReadonlySet<string>;
  /** Known project-relative skills directories (e.g. `.agents/skills`, `.claude/skills`). */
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
      // Sync never installs outside known skills directories (e.g. Eve subagents),
      // so never drop those entries even if a dependency ships a colliding name.
      if (!options.knownSkillsDirs.has(posix.dirname(normalizedPath))) {
        return stats?.isDirectory() ?? false;
      }

      if (stats) {
        // Files still exist at this path on disk. In a real run, any sync-owned
        // pruned path has already been deleted; in a dry run, drop only exact
        // paths proven sync-owned and scheduled for pruning.
        if (options.dryRun && options.prunedPaths?.has(normalizedPath)) {
          return null;
        }
        return stats.isDirectory();
      }

      // Path does not exist on disk: keep teammate agent entries for skills that
      // are still active or preserved (e.g. `skills add --gitignore`).
      const skillName = posix.basename(normalizedPath);
      const isStillRelevant =
        options.activeSkillNames.has(skillName) ||
        Boolean(options.preservedSkillNames?.has(skillName));
      return isStillRelevant ? false : null;
    },
  });
}
