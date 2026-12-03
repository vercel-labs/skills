import { existsSync } from 'fs';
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

const PROBE_NAME = 'x7f3a9c2e';

/**
 * Walk up from `cwd` looking for `.git` (a directory in standard repos or a file
 * in worktrees/submodules). Returns the repository root or `null`.
 */
export function findGitRoot(cwd: string): string | null {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
  }
}

function splitLines(content: string): { lines: string[]; eol: '\n' | '\r\n' } {
  const eol: '\n' | '\r\n' = content.includes('\r\n') ? '\r\n' : '\n';
  const normalized = content.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (normalized.endsWith('\n')) {
    lines.pop();
  }
  return { lines, eol };
}

/**
 * Locate the `# skills:start` ... `# skills:end` managed section in `lines`.
 * Returns `'malformed'` if a start marker has no matching end marker after it.
 */
export function findManagedBlock(lines: readonly string[]): ManagedBlock | 'malformed' | null {
  const startLine = lines.findIndex((line) => line.trim() === GITIGNORE_START_MARKER);
  if (startLine === -1) return null;

  let endLine = -1;
  for (let i = startLine + 1; i < lines.length; i++) {
    if (lines[i]!.trim() === GITIGNORE_END_MARKER) {
      endLine = i;
      break;
    }
  }
  if (endLine === -1) return 'malformed';

  const entries: string[] = [];
  for (let i = startLine + 1; i < endLine; i++) {
    const trimmed = lines[i]!.trim();
    if (trimmed && !trimmed.startsWith('#')) {
      entries.push(trimmed);
    }
  }

  return { startLine, endLine, entries };
}

/**
 * Return `.gitignore` content with our managed block removed so user rules can
 * be evaluated without matching entries that `skills sync` itself wrote.
 */
export function stripManagedBlock(content: string): string {
  const { lines, eol } = splitLines(content);
  const block = findManagedBlock(lines);
  if (!block || block === 'malformed') return content;
  const remaining = [...lines.slice(0, block.startLine), ...lines.slice(block.endLine + 1)];
  return remaining.join(eol);
}

function compareCodepoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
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
  const sorted = [...new Set(entries)].sort(compareCodepoint);

  if (existingContent === null) {
    if (sorted.length === 0) return null;
    return [GITIGNORE_START_MARKER, ...sorted, GITIGNORE_END_MARKER, ''].join('\n');
  }

  const { lines, eol } = splitLines(existingContent);
  const block = findManagedBlock(lines);
  if (block === 'malformed') return null;

  if (block) {
    if (sorted.length > 0) {
      const nextLines = [
        ...lines.slice(0, block.startLine),
        GITIGNORE_START_MARKER,
        ...sorted,
        GITIGNORE_END_MARKER,
        ...lines.slice(block.endLine + 1),
      ];
      return nextLines.join(eol) + eol;
    }

    // Remove the managed block and clean up adjacent separator blank lines.
    const before = lines.slice(0, block.startLine);
    const after = lines.slice(block.endLine + 1);
    const hasBefore = before.some((l) => l.trim().length > 0);
    const hasAfter = after.some((l) => l.trim().length > 0);

    if (!hasBefore && !hasAfter) return '';

    if (!hasAfter) {
      while (before.length > 0 && before[before.length - 1]!.trim() === '') {
        before.pop();
      }
      return before.join(eol) + eol;
    }

    if (!hasBefore) {
      while (after.length > 0 && after[0]!.trim() === '') {
        after.shift();
      }
      return after.join(eol) + eol;
    }

    if (before[before.length - 1]!.trim() === '' && after[0]!.trim() === '') {
      after.shift();
    }
    return [...before, ...after].join(eol) + eol;
  }

  // No managed block exists yet.
  if (sorted.length === 0) return existingContent;

  const hasContent = lines.some((l) => l.trim().length > 0);
  if (!hasContent) {
    return [GITIGNORE_START_MARKER, ...sorted, GITIGNORE_END_MARKER].join(eol) + eol;
  }

  const trimmedBefore = [...lines];
  while (trimmedBefore.length > 0 && trimmedBefore[trimmedBefore.length - 1]!.trim() === '') {
    trimmedBefore.pop();
  }
  return (
    [...trimmedBefore, '', GITIGNORE_START_MARKER, ...sorted, GITIGNORE_END_MARKER].join(eol) + eol
  );
}

function escapeRegexChar(ch: string): string {
  return /[\\^$.*+?()[\]{}|/]/.test(ch) ? `\\${ch}` : ch;
}

function stripTrailingUnescapedSpaces(line: string): string {
  let end = line.length;
  while (end > 0 && line[end - 1] === ' ') {
    let backslashes = 0;
    for (let i = end - 2; i >= 0 && line[i] === '\\'; i--) backslashes++;
    if (backslashes % 2 === 1) break;
    end--;
  }
  return line.slice(0, end);
}

function hasTrailingUnescapedSlash(pattern: string): boolean {
  if (!pattern.endsWith('/')) return false;
  let backslashes = 0;
  for (let i = pattern.length - 2; i >= 0 && pattern[i] === '\\'; i--) backslashes++;
  return backslashes % 2 === 0;
}

/**
 * Convert a single gitignore pattern (after `!`, trailing `/`, and leading `/`
 * stripping) into a RegExp body matching POSIX paths.
 */
function globToRegexBody(pattern: string): string {
  let out = '';
  let i = 0;
  while (i < pattern.length) {
    // Handle `/**/`, `/**`, `**/`, and standalone `**` per gitignore(5).
    if (pattern.slice(i) === '**' && (i === 0 || pattern[i - 1] === '/')) {
      out += '.*';
      i += 2;
      continue;
    }
    if (pattern.slice(i, i + 3) === '**/' && (i === 0 || pattern[i - 1] === '/')) {
      out += '(?:.+/)?';
      i += 3;
      continue;
    }
    if (pattern.slice(i) === '/**') {
      out += '/.+';
      i += 3;
      continue;
    }
    if (pattern.slice(i, i + 4) === '/**/') {
      out += '(?:/|/.+/)';
      i += 4;
      continue;
    }

    const ch = pattern[i]!;
    if (ch === '\\') {
      if (i + 1 < pattern.length) {
        out += escapeRegexChar(pattern[i + 1]!);
        i += 2;
      } else {
        out += '\\\\';
        i += 1;
      }
      continue;
    }
    if (ch === '*') {
      out += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      out += '[^/]';
      i += 1;
      continue;
    }
    if (ch === '[') {
      // Find closing `]` (a `]` immediately after `[` or `[!`/`[^` is literal).
      let j = i + 1;
      let negatedClass = false;
      if (j < pattern.length && (pattern[j] === '!' || pattern[j] === '^')) {
        negatedClass = true;
        j++;
      }
      if (j < pattern.length && pattern[j] === ']') {
        j++;
      }
      let closed = -1;
      for (; j < pattern.length; j++) {
        if (pattern[j] === '\\' && j + 1 < pattern.length) {
          j++;
          continue;
        }
        if (pattern[j] === ']') {
          closed = j;
          break;
        }
      }
      if (closed === -1) {
        out += '\\[';
        i += 1;
      } else {
        const innerStart = i + 1 + (negatedClass ? 1 : 0);
        const rawInner = pattern.slice(innerStart, closed);
        const escapedInner = rawInner.replace(/\//g, '\\/');
        out += negatedClass ? `(?!/)(?:[^${escapedInner}])` : `(?!/)[${escapedInner}]`;
        i = closed + 1;
      }
      continue;
    }

    out += escapeRegexChar(ch);
    i += 1;
  }
  return out;
}

/** Compile a single `.gitignore` line into a rule, or `null` for comments/blank lines. */
export function compileGitignoreRule(rawLine: string): GitignoreRule | null {
  const withoutCr = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
  if (!withoutCr || withoutCr.startsWith('#')) return null;

  let line = stripTrailingUnescapedSpaces(withoutCr);
  if (!line) return null;

  let negated = false;
  if (line.startsWith('!')) {
    negated = true;
    line = line.slice(1);
    if (!line) return null;
  }

  let dirOnly = false;
  if (hasTrailingUnescapedSlash(line)) {
    dirOnly = true;
    line = line.slice(0, -1);
    if (!line) return null;
  }

  // Per gitignore(5): a slash at the beginning or middle anchors the pattern
  // to the directory containing the `.gitignore` file.
  const anchored = line.includes('/');
  if (line.startsWith('/')) {
    line = line.slice(1);
    if (!line) return null;
  }

  const body = globToRegexBody(line);
  const source = anchored ? `^${body}$` : `(?:^|/)${body}$`;
  return { negated, dirOnly, regex: new RegExp(source) };
}

/** Parse all active rules from `.gitignore` file text. */
export function parseGitignoreRules(content: string): GitignoreRule[] {
  const rules: GitignoreRule[] = [];
  for (const line of content.split('\n')) {
    const rule = compileGitignoreRule(line);
    if (rule) rules.push(rule);
  }
  return rules;
}

interface ScopedGitignore {
  baseDir: string;
  rules: GitignoreRule[];
}

function toPosixPath(p: string): string {
  return p.split(sep).join('/');
}

/**
 * Evaluate whether `targetAbsPath` is ignored by `.gitignore` files belonging to
 * the repository (from `topDir` down to `dirname(targetAbsPath)`), excluding our
 * managed block in `cwd/.gitignore`.
 */
export class UserGitignoreChecker {
  private readonly topDir: string;
  private readonly cwdResolved: string;
  private readonly cwdUserContent: string | null;
  private readonly cache = new Map<string, GitignoreRule[]>();

  constructor(cwd: string, gitRoot: string | null, cwdGitignoreContent: string | null) {
    this.cwdResolved = resolve(cwd);
    this.topDir = gitRoot ? resolve(gitRoot) : this.cwdResolved;
    this.cwdUserContent =
      cwdGitignoreContent !== null ? stripManagedBlock(cwdGitignoreContent) : null;
  }

  private async getRulesForDir(dir: string): Promise<GitignoreRule[]> {
    const resolved = resolve(dir);
    const cached = this.cache.get(resolved);
    if (cached) return cached;

    let content: string | null = null;
    if (resolved === this.cwdResolved) {
      content = this.cwdUserContent;
    } else {
      try {
        content = await readFile(join(resolved, '.gitignore'), 'utf-8');
      } catch {
        content = null;
      }
    }

    const rules = content ? parseGitignoreRules(content) : [];
    this.cache.set(resolved, rules);
    return rules;
  }

  private async loadScopedRulesUpTo(dir: string): Promise<ScopedGitignore[]> {
    const rel = toPosixPath(relative(this.topDir, dir));
    const dirs: string[] = [this.topDir];
    if (rel && rel !== '.' && !rel.startsWith('..')) {
      let current = this.topDir;
      for (const segment of rel.split('/')) {
        current = join(current, segment);
        dirs.push(current);
      }
    }

    const scoped: ScopedGitignore[] = [];
    for (const d of dirs) {
      const rules = await this.getRulesForDir(d);
      if (rules.length > 0) {
        scoped.push({ baseDir: d, rules });
      }
    }
    return scoped;
  }

  private evaluateAtLevel(
    absPath: string,
    isDir: boolean,
    scopedFiles: readonly ScopedGitignore[]
  ): 'ignored' | 'negated' | 'unmatched' {
    let state: 'ignored' | 'negated' | 'unmatched' = 'unmatched';
    for (const { baseDir, rules } of scopedFiles) {
      const rel = toPosixPath(relative(baseDir, absPath));
      if (!rel || rel.startsWith('..')) continue;
      for (const rule of rules) {
        if (rule.dirOnly && !isDir) continue;
        if (rule.regex.test(rel)) {
          state = rule.negated ? 'negated' : 'ignored';
        }
      }
    }
    return state;
  }

  private async evaluatePath(
    relPath: string,
    isDir: boolean
  ): Promise<'ignored' | 'negated' | 'unmatched'> {
    const targetAbs = resolve(this.cwdResolved, relPath);
    const relFromTop = toPosixPath(relative(this.topDir, targetAbs));
    if (!relFromTop || relFromTop.startsWith('..')) return 'unmatched';

    const segments = relFromTop.split('/');
    // 1. Check every ancestor directory from top to bottom. If any ancestor is
    //    ignored, git will not descend into it, so the target is ignored.
    let current = this.topDir;
    for (let i = 0; i < segments.length - 1; i++) {
      const parentDir = current;
      current = join(current, segments[i]!);
      const scoped = await this.loadScopedRulesUpTo(parentDir);
      if (this.evaluateAtLevel(current, true, scoped) === 'ignored') {
        return 'ignored';
      }
    }

    // 2. Check the target path itself against rules from topDir down to its parent.
    const scoped = await this.loadScopedRulesUpTo(dirname(targetAbs));
    return this.evaluateAtLevel(targetAbs, isDir, scoped);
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
    if (state === 'negated') {
      const parent = posix.dirname(relPath);
      if (parent && parent !== '.') {
        const probePath = posix.join(parent, PROBE_NAME);
        if ((await this.evaluatePath(probePath, isDir)) === 'ignored') return true;
      }
    }
    return false;
  }
}

/**
 * Normalize a relative POSIX path into a `.gitignore` entry anchored at `cwd`,
 * without a trailing slash so git ignores both symlinks and directories.
 */
export function formatGitignoreEntry(relPath: string): string {
  const normalized = relPath.replace(/^\/+/, '').replace(/\/+$/, '');
  return `/${normalized}`;
}

/**
 * Extract the relative POSIX path (without leading/trailing slashes) from an
 * entry inside our managed block.
 */
export function parseManagedEntryPath(entry: string): string {
  return entry.trim().replace(/^\/+/, '').replace(/\/+$/, '');
}

/**
 * Whether any directory between `cwd` and `dirname(dest)` is itself a symlink
 * (e.g. `.claude/skills -> ../.agents/skills`). Git tracks the directory symlink
 * itself rather than paths beneath it, so entries beneath it do not belong in `.gitignore`.
 */
export async function hasSymlinkParentDir(dest: string, cwd: string): Promise<boolean> {
  const relParent = relative(cwd, dirname(dest));
  if (!relParent || relParent === '.' || relParent.startsWith('..') || isAbsolute(relParent)) {
    return false;
  }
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
  const byRel = new Map<string, boolean>();
  for (const dest of new Set(paths)) {
    const rel = relative(cwd, dest);
    if (!rel || rel === '.' || rel.startsWith('..') || isAbsolute(rel)) continue;
    const stats = await lstat(dest).catch(() => null);
    if (!stats) continue;
    if (await hasSymlinkParentDir(dest, cwd)) continue;
    const relPath = toPosixPath(rel);
    const isDir = stats.isDirectory();
    const existing = byRel.get(relPath);
    byRel.set(relPath, existing === undefined ? isDir : existing && isDir);
  }
  return [...byRel.entries()].map(([relPath, isDir]) => ({ relPath, isDir }));
}

/**
 * Add installed skill paths (e.g. from `skills add --gitignore`) into the
 * `# skills:start` / `# skills:end` managed section of `cwd/.gitignore`,
 * preserving existing managed entries and skipping any path whose target folder
 * is already ignored by user `.gitignore` rules.
 */
export async function addPathsToGitignore(options: {
  cwd: string;
  paths: readonly SyncedSkillPath[];
}): Promise<UpdateSyncGitignoreResult> {
  const { cwd, paths } = options;
  if (paths.length === 0) {
    return { status: 'unchanged', added: [], removed: [] };
  }

  const gitignorePath = join(cwd, '.gitignore');
  const gitRoot = findGitRoot(cwd);

  let existingContent: string | null = null;
  try {
    existingContent = await readFile(gitignorePath, 'utf-8');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      throw error;
    }
  }

  let previousEntries: string[] = [];
  if (existingContent !== null) {
    const { lines } = splitLines(existingContent);
    const block = findManagedBlock(lines);
    if (block === 'malformed') {
      return { status: 'malformed', added: [], removed: [] };
    }
    if (block) {
      previousEntries = block.entries;
    }
  }

  const candidates = new Map<string, boolean>();
  for (const { relPath, isDir } of paths) {
    const normalized = parseManagedEntryPath(relPath);
    if (!normalized) continue;
    const existing = candidates.get(normalized);
    candidates.set(normalized, existing === undefined ? isDir : existing && isDir);
  }

  for (const entry of previousEntries) {
    const normalized = parseManagedEntryPath(entry);
    if (!normalized || candidates.has(normalized)) continue;
    const stats = await lstat(resolve(cwd, normalized)).catch(() => null);
    candidates.set(normalized, stats?.isDirectory() ?? false);
  }

  const checker = new UserGitignoreChecker(cwd, gitRoot, existingContent);
  const desiredEntries: string[] = [];
  for (const [relPath, isDir] of candidates) {
    if (await checker.isCoveredByUserRules(relPath, isDir)) continue;
    desiredEntries.push(formatGitignoreEntry(relPath));
  }
  desiredEntries.sort(compareCodepoint);

  const nextContent = updateManagedBlock(existingContent, desiredEntries);
  if (nextContent === null || nextContent === existingContent) {
    return { status: 'unchanged', added: [], removed: [] };
  }

  const prevSet = new Set(previousEntries);
  const nextSet = new Set(desiredEntries);
  const added = desiredEntries.filter((e) => !prevSet.has(e));
  const removed = previousEntries.filter((e) => !nextSet.has(e));

  await writeFile(gitignorePath, nextContent, 'utf-8');

  return {
    status: existingContent === null ? 'created' : 'updated',
    added,
    removed,
  };
}

/**
 * Reconcile `cwd/.gitignore` with the current set of synced skill paths.
 */
export async function updateSyncGitignore(options: {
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
  const {
    cwd,
    mode,
    frozen,
    dryRun,
    syncedPaths,
    activeSkillNames,
    preservedSkillNames,
    prunedPaths,
    knownSkillsDirs,
  } = options;

  if (mode === 'never') {
    return { status: 'skipped', added: [], removed: [] };
  }

  if (mode === 'auto' && frozen) {
    return { status: 'skipped', added: [], removed: [] };
  }

  const gitignorePath = join(cwd, '.gitignore');
  const gitRoot = findGitRoot(cwd);

  let existingContent: string | null = null;
  try {
    existingContent = await readFile(gitignorePath, 'utf-8');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      throw error;
    }
  }

  if (mode === 'auto' && gitRoot === null && existingContent === null) {
    return { status: 'skipped', added: [], removed: [] };
  }

  let previousEntries: string[] = [];
  if (existingContent !== null) {
    const { lines } = splitLines(existingContent);
    const block = findManagedBlock(lines);
    if (block === 'malformed') {
      return { status: 'malformed', added: [], removed: [] };
    }
    if (block) {
      previousEntries = block.entries;
    }
  }

  const candidates = new Map<string, boolean>();
  for (const { relPath, isDir } of syncedPaths) {
    const normalized = parseManagedEntryPath(relPath);
    if (!normalized) continue;
    // Prefer `false` (symlink/conservative) if seen with both values; in practice
    // each path appears once.
    const existing = candidates.get(normalized);
    candidates.set(normalized, existing === undefined ? isDir : existing && isDir);
  }

  // Keep existing managed entries unless that exact path is a sync-managed path
  // that was proven sync-owned and pruned (or is a missing path in a known skills
  // directory that no longer belongs to any active or preserved skill).
  for (const entry of previousEntries) {
    const normalized = parseManagedEntryPath(entry);
    if (!normalized || candidates.has(normalized)) continue;
    const parentDir = posix.dirname(normalized);
    const skillName = posix.basename(normalized);
    const isKnownSkillDir = knownSkillsDirs.has(parentDir);

    // Sync never installs outside known skills directories (e.g. Eve subagents),
    // so never drop those entries even if a dependency ships a colliding name.
    if (!isKnownSkillDir) {
      const stats = await lstat(resolve(cwd, normalized)).catch(() => null);
      candidates.set(normalized, stats?.isDirectory() ?? false);
      continue;
    }

    const stats = await lstat(resolve(cwd, normalized)).catch(() => null);
    if (stats) {
      // Files still exist at this path on disk. In a real run, any sync-owned
      // pruned path has already been deleted; in a dry run, drop only exact
      // paths proven sync-owned and scheduled for pruning.
      if (!(dryRun && prunedPaths?.has(normalized))) {
        candidates.set(normalized, stats.isDirectory());
      }
      continue;
    }

    // Path does not exist on disk: keep teammate agent entries for skills that
    // are still active or preserved (e.g. `skills add --gitignore`).
    if (activeSkillNames.has(skillName) || preservedSkillNames?.has(skillName)) {
      candidates.set(normalized, false);
    }
  }

  const checker = new UserGitignoreChecker(cwd, gitRoot, existingContent);
  const desiredEntries: string[] = [];
  for (const [relPath, isDir] of candidates) {
    if (await checker.isCoveredByUserRules(relPath, isDir)) continue;
    desiredEntries.push(formatGitignoreEntry(relPath));
  }
  desiredEntries.sort(compareCodepoint);

  const nextContent = updateManagedBlock(existingContent, desiredEntries);
  if (nextContent === null || nextContent === existingContent) {
    return { status: 'unchanged', added: [], removed: [] };
  }

  const prevSet = new Set(previousEntries);
  const nextSet = new Set(desiredEntries);
  const added = desiredEntries.filter((e) => !prevSet.has(e));
  const removed = previousEntries.filter((e) => !nextSet.has(e));

  if (!dryRun) {
    await writeFile(gitignorePath, nextContent, 'utf-8');
  }

  return {
    status: existingContent === null ? 'created' : 'updated',
    added,
    removed,
  };
}
