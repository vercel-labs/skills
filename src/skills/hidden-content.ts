import { open, readdir, realpath, stat, type FileHandle } from 'fs/promises';
import { join } from 'path';
import { diagnostics, warn } from '../diagnostics.ts';
import { findCloneRoot } from '../sources/clone-marker.ts';
import { isAllowedLinkTarget, isExcluded, type HashedFile } from './hash.ts';

/**
 * Text in a skill that a person reviewing it cannot see but an agent still
 * reads (#599): comments vanish when Markdown is rendered, and invisible
 * Unicode is never drawn.
 */
export interface HiddenContent {
  /** File path relative to the skill folder, `/`-separated. */
  path: string;
  /** 1-based line where the hidden text starts. */
  line: number;
  kind: HiddenContentKind;
  /** The hidden text made readable: the comment, the decoded text, or the code points. */
  text: string;
}

export type HiddenContentKind =
  | 'html-comment'
  | 'markdown-comment'
  | 'unicode-tags'
  | 'variation-selectors'
  | 'bidi-controls'
  | 'invisible-characters';

/** Maximum hidden-content findings collected across a skill's files. */
export const MAX_HIDDEN_CONTENT_FINDINGS = 100;

/** Maximum bytes read and scanned from a single file. */
export const MAX_SCAN_FILE_BYTES = 2 * 1024 * 1024;

/** Maximum text bytes scanned across all files in a skill. */
export const MAX_SCAN_TOTAL_BYTES = 10 * 1024 * 1024;

const MAX_SCAN_ENTRIES = 10_000;
const BINARY_SNIFF_BYTES = 4 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;

export interface HiddenContentScanOptions {
  /** Maximum bytes read and scanned per file. Defaults to `MAX_SCAN_FILE_BYTES`. */
  maxFileBytes?: number;
  /** Maximum text bytes scanned across the skill. Defaults to `MAX_SCAN_TOTAL_BYTES`. */
  maxTotalBytes?: number;
  /** Maximum raw bytes read from disk across the skill, including binary probes. */
  maxReadBytes?: number;
  /** Maximum filesystem entries visited during traversal. */
  maxEntries?: number;
}

/** Maximum UTF-16 code units kept per finding's decoded text. */
const MAX_HIDDEN_TEXT_LENGTH = 1000;

const MARKDOWN_FILE = /\.(?:md|mdx|markdown)$/i;

// An unclosed comment hides the rest of the file.
const HTML_COMMENT = /<!--([\s\S]*?)(?:-->|$)/dg;

// `[//]: # (text)`: a link reference definition that nothing links to, the
// usual way to write a comment in Markdown.
const MARKDOWN_COMMENT =
  /^ {0,3}\[[^\]\n]+\]:[ \t]*(?:<>|#)[ \t]+(?:"([^"\n]*)"|'([^'\n]*)'|\(([^)\n]*)\))[ \t]*$/dgm;

// Tag characters spell ASCII that is never drawn. Emoji flags such as
// England's are U+1F3F4, a few tag letters or digits, then the cancel tag.
const TAGS = /(\u{1F3F4}?)([\u{E0000}-\u{E007F}]+)/gu;
const FLAG_TAGS = /^[\u{E0030}-\u{E0039}\u{E0061}-\u{E007A}]{2,7}\u{E007F}$/u;

// One selector after a character picks its glyph, as U+FE0F makes U+2764 a red
// heart, and a CJK ideograph takes one from U+E0100 up. A run carries one byte each.
const SELECTORS = /[\uFE00-\uFE0F\u{E0100}-\u{E01EF}]{2,}/gu;
const SUPPLEMENTAL_SELECTOR = /[\u{E0100}-\u{E01EF}]/u;

// Embeddings, overrides and isolates reorder what is displayed (Trojan Source).
const BIDI = /[\u202A-\u202E\u2066-\u2069]+/g;

// One character that takes no space cannot hide a message, and a lone ZWNJ or
// ZWJ is part of Arabic, Persian and Indic words and of emoji. A run can.
const INVISIBLE = /[\u200B-\u200D\u2060-\u2064\uFEFF\u180E\u3164\uFFA0]{2,}/g;

// Any of the characters above, plus LRM and RLM, inside text that is shown.
const UNDRAWN =
  /[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF\u180E\u3164\uFFA0\uFE00-\uFE0F\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;

type IndexedFinding = HiddenContent & { index: number };

/**
 * Find text in `files` that is hidden from a reader. Binary files are skipped,
 * and comments are only looked for in Markdown files, outside code.
 */
export function findHiddenContent(files: HashedFile[]): HiddenContent[] {
  const orderedFiles = [...files].sort((a, b) => {
    if (a.path === 'SKILL.md' && b.path !== 'SKILL.md') return -1;
    if (b.path === 'SKILL.md' && a.path !== 'SKILL.md') return 1;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });

  const found: IndexedFinding[] = [];
  let scannedBytes = 0;

  for (const { path, content } of orderedFiles) {
    const remaining = MAX_HIDDEN_CONTENT_FINDINGS - found.length;
    if (remaining <= 0) break;

    const fileBudget = Math.min(MAX_SCAN_FILE_BYTES, MAX_SCAN_TOTAL_BYTES - scannedBytes);
    if (fileBudget <= 0) break;

    let text: string;
    if (typeof content === 'string') {
      text = content.length > fileBudget ? content.slice(0, fileBudget) : content;
      scannedBytes += text.length;
    } else {
      const slice = content.length > fileBudget ? content.subarray(0, fileBudget) : content;
      if (slice.includes(0)) continue;
      text = slice.toString('utf8');
      scannedBytes += slice.length;
    }

    found.push(...scanTextForHiddenContent(path, text, remaining));
  }

  return finalizeFindings(found);
}

/**
 * Scan a disk-backed skill folder for hidden text while enforcing per-file and
 * aggregate byte budgets during traversal so oversized supporting files are
 * never loaded into memory.
 */
export async function findHiddenContentInDir(
  skillDir: string,
  options: HiddenContentScanOptions = {}
): Promise<HiddenContent[]> {
  const maxFileBytes = options.maxFileBytes ?? MAX_SCAN_FILE_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? MAX_SCAN_TOTAL_BYTES;
  const maxReadBytes = options.maxReadBytes ?? maxTotalBytes * 2;
  const maxEntries = options.maxEntries ?? MAX_SCAN_ENTRIES;

  const cloneRoot = await findCloneRoot(skillDir);
  const realSkillDir = await realpath(skillDir);
  const root = cloneRoot ?? realSkillDir;

  const state: ScanState = {
    found: [],
    scannedBytes: 0,
    readBytes: 0,
    visitedEntries: 0,
    maxFileBytes,
    maxTotalBytes,
    maxReadBytes,
    maxEntries,
  };

  await scanDir(skillDir, realSkillDir, '', root, new Set(), state);
  return finalizeFindings(state.found);
}

interface ScanState {
  found: IndexedFinding[];
  scannedBytes: number;
  readBytes: number;
  visitedEntries: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  maxReadBytes: number;
  maxEntries: number;
}

interface ResolvedEntry {
  name: string;
  fullPath: string;
  openPath: string;
  isDirectory: boolean;
  realPath: string;
}

function isScanBudgetExhausted(state: ScanState): boolean {
  return (
    state.found.length >= MAX_HIDDEN_CONTENT_FINDINGS ||
    state.scannedBytes >= state.maxTotalBytes ||
    state.readBytes >= state.maxReadBytes
  );
}

async function scanDir(
  dir: string,
  realDir: string,
  prefix: string,
  root: string,
  ancestors: ReadonlySet<string>,
  state: ScanState
): Promise<void> {
  if (
    ancestors.has(realDir) ||
    isScanBudgetExhausted(state) ||
    state.visitedEntries >= state.maxEntries
  ) {
    return;
  }
  const branch = new Set(ancestors).add(realDir);

  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }

  // Prioritize root SKILL.md before applying entry caps so it is always visited first.
  entries.sort((a, b) => {
    if (prefix === '') {
      if (a.name === 'SKILL.md' && b.name !== 'SKILL.md') return -1;
      if (b.name === 'SKILL.md' && a.name !== 'SKILL.md') return 1;
    }
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });

  const resolved: ResolvedEntry[] = [];
  for (const entry of entries) {
    if (state.visitedEntries >= state.maxEntries) break;
    state.visitedEntries++;

    if (isExcluded(entry.name, entry.isDirectory())) continue;

    const fullPath = join(dir, entry.name);
    let isDirectory = entry.isDirectory();
    let openPath = fullPath;
    let childRealPath = join(realDir, entry.name);

    if (entry.isSymbolicLink()) {
      const target = await realpath(fullPath).catch(() => null);
      if (!target || !isAllowedLinkTarget(root, target)) continue;
      const targetStat = await stat(target).catch(() => null);
      if (!targetStat) continue;
      isDirectory = targetStat.isDirectory();
      if (isDirectory) {
        if (isExcluded(entry.name, true)) continue;
      } else if (!targetStat.isFile()) {
        continue;
      }
      openPath = target;
      childRealPath = target;
    } else if (!isDirectory && !entry.isFile()) {
      continue;
    }

    resolved.push({
      name: entry.name,
      fullPath,
      openPath,
      isDirectory,
      realPath: childRealPath,
    });
  }

  // Sort by exact relative path order (`name/` for directories, `name` for files,
  // with root `SKILL.md` first) to match `findHiddenContent`.
  resolved.sort((a, b) => {
    if (prefix === '') {
      if (a.name === 'SKILL.md' && b.name !== 'SKILL.md') return -1;
      if (b.name === 'SKILL.md' && a.name !== 'SKILL.md') return 1;
    }
    const keyA = a.isDirectory ? `${a.name}/` : a.name;
    const keyB = b.isDirectory ? `${b.name}/` : b.name;
    return keyA < keyB ? -1 : keyA > keyB ? 1 : 0;
  });

  for (const entry of resolved) {
    if (isScanBudgetExhausted(state)) break;
    const relativePath = prefix + entry.name;

    if (entry.isDirectory) {
      await scanDir(entry.fullPath, entry.realPath, `${relativePath}/`, root, branch, state);
      continue;
    }

    const remainingFindings = MAX_HIDDEN_CONTENT_FINDINGS - state.found.length;
    const fileBudget = Math.min(
      state.maxFileBytes,
      state.maxTotalBytes - state.scannedBytes,
      state.maxReadBytes - state.readBytes
    );
    if (remainingFindings <= 0 || fileBudget <= 0) break;

    const result = await readBoundedTextFile(entry.openPath, fileBudget).catch(() => null);
    if (!result) continue;

    state.readBytes += result.bytesRead;
    if (result.text === null) continue;

    state.scannedBytes += result.textBytes;
    state.found.push(...scanTextForHiddenContent(relativePath, result.text, remainingFindings));
  }
}

interface BoundedReadResult {
  text: string | null;
  bytesRead: number;
  textBytes: number;
}

async function readBoundedTextFile(filePath: string, maxBytes: number): Promise<BoundedReadResult> {
  if (maxBytes <= 0) return { text: null, bytesRead: 0, textBytes: 0 };

  let handle: FileHandle | undefined;
  try {
    handle = await open(filePath, 'r');
    const st = await handle.stat();
    if (!st.isFile() || st.size === 0) {
      return { text: null, bytesRead: 0, textBytes: 0 };
    }

    const limit = Math.min(st.size, maxBytes);
    const chunks: Buffer[] = [];
    let totalRead = 0;

    while (totalRead < limit) {
      const chunkCap = totalRead === 0 ? BINARY_SNIFF_BYTES : READ_CHUNK_BYTES;
      const toRead = Math.min(limit - totalRead, chunkCap);
      const buf = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await handle.read(buf, 0, toRead, totalRead);
      if (bytesRead === 0) break;

      const slice = bytesRead === toRead ? buf : buf.subarray(0, bytesRead);
      totalRead += bytesRead;
      if (slice.includes(0)) {
        return { text: null, bytesRead: totalRead, textBytes: 0 };
      }
      chunks.push(slice);
    }

    if (totalRead === 0) return { text: null, bytesRead: 0, textBytes: 0 };
    const buffer = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalRead);
    return { text: buffer.toString('utf8'), bytesRead: totalRead, textBytes: totalRead };
  } finally {
    await handle?.close().catch(() => {});
  }
}

function scanTextForHiddenContent(path: string, text: string, remaining: number): IndexedFinding[] {
  let newlineOffsets: number[] | undefined;
  const fileFound: IndexedFinding[] = [];
  const add = (kind: HiddenContentKind, index: number, hidden: string) => {
    newlineOffsets ??= buildNewlineOffsets(text);
    fileFound.push({
      path,
      line: lineNumberAt(newlineOffsets, index),
      kind,
      text: capText(hidden).replace(UNDRAWN, (c) => `<${codePoint(c)}>`),
      index,
    });
  };

  if (MARKDOWN_FILE.test(path)) {
    // Blank out code, keeping offsets, so matches index into `text`.
    const prose = blankMarkdownCode(text);
    let htmlMatches = 0;
    for (const match of prose.matchAll(HTML_COMMENT)) {
      const [start, end] = match.indices![1]!;
      const comment = text.slice(start, end).trim();
      if (comment) {
        add('html-comment', match.index, comment);
        if (++htmlMatches >= remaining) break;
      }
    }
    let mdMatches = 0;
    for (const match of prose.matchAll(MARKDOWN_COMMENT)) {
      const title = match.indices!.slice(1).find(Boolean)!;
      add('markdown-comment', match.index, text.slice(...title));
      if (++mdMatches >= remaining) break;
    }
  }

  let tagMatches = 0;
  for (const match of text.matchAll(TAGS)) {
    const run = match[2]!;
    if (match[1] && FLAG_TAGS.test(run)) continue;
    let ascii = '';
    for (const c of run) {
      const code = c.codePointAt(0)! - 0xe0000;
      if (code >= 0x20 && code < 0x7f) {
        ascii += String.fromCharCode(code);
        if (ascii.length > MAX_HIDDEN_TEXT_LENGTH) break;
      }
    }
    add('unicode-tags', match.index + match[1]!.length, ascii || codePoints(run));
    if (++tagMatches >= remaining) break;
  }

  let selectorMatches = 0;
  for (const match of text.matchAll(SELECTORS)) {
    const run = match[0];
    if (!SUPPLEMENTAL_SELECTOR.test(run)) continue;
    const bytes: number[] = [];
    for (const c of run) {
      if (bytes.length >= MAX_HIDDEN_TEXT_LENGTH * 4) break;
      const code = c.codePointAt(0)!;
      bytes.push(code <= 0xfe0f ? code - 0xfe00 : code - 0xe0100 + 16);
    }
    add('variation-selectors', match.index, Buffer.from(bytes).toString('utf8'));
    if (++selectorMatches >= remaining) break;
  }

  let bidiMatches = 0;
  let bidiLine: { start: number; end: number; controls: string } | null = null;
  for (const match of text.matchAll(BIDI)) {
    if (bidiLine && match.index < bidiLine.end) {
      bidiLine.controls += match[0];
      continue;
    }
    if (bidiLine) {
      add('bidi-controls', bidiLine.start, codePoints(bidiLine.controls));
      bidiLine = null;
      if (++bidiMatches >= remaining) break;
    }
    const nl = text.indexOf('\n', match.index);
    bidiLine = { start: match.index, end: nl === -1 ? text.length : nl, controls: match[0] };
  }
  if (bidiLine) add('bidi-controls', bidiLine.start, codePoints(bidiLine.controls));

  let invisibleMatches = 0;
  for (const match of text.matchAll(INVISIBLE)) {
    add('invisible-characters', match.index, codePoints(match[0]));
    if (++invisibleMatches >= remaining) break;
  }

  if (fileFound.length > remaining) {
    fileFound.sort((a, b) => a.index - b.index);
    return fileFound.slice(0, remaining);
  }
  return fileFound;
}

function finalizeFindings(found: IndexedFinding[]): HiddenContent[] {
  return found
    .sort((a, b) => (a.path === b.path ? a.index - b.index : a.path < b.path ? -1 : 1))
    .map(({ index: _, ...hidden }) => hidden);
}

function buildNewlineOffsets(text: string): number[] {
  const offsets: number[] = [];
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) {
    offsets.push(i);
  }
  return offsets;
}

/** 1-based line number for `index`, using precomputed `\n` offsets in O(log n). */
function lineNumberAt(newlineOffsets: number[], index: number): number {
  let low = 0;
  let high = newlineOffsets.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (newlineOffsets[mid]! < index) low = mid + 1;
    else high = mid;
  }
  return low + 1;
}

function capText(text: string): string {
  if (text.length <= MAX_HIDDEN_TEXT_LENGTH) return text;
  const code = text.charCodeAt(MAX_HIDDEN_TEXT_LENGTH - 1);
  const end =
    code >= 0xd800 && code <= 0xdbff ? MAX_HIDDEN_TEXT_LENGTH - 1 : MAX_HIDDEN_TEXT_LENGTH;
  return `${text.slice(0, end)}…`;
}

/**
 * Blank out Markdown fenced code blocks and inline code spans in linear time,
 * preserving exact offsets and newline positions so matches index into `text`.
 */
function blankMarkdownCode(text: string): string {
  if (!text.includes('`') && !text.includes('~')) return text;

  const lines = text.split('\n');
  let fenceChar: string | null = null;
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fence = parseFence(line);
    if (fenceChar !== null) {
      lines[i] = ' '.repeat(line.length);
      if (fence && fence.char === fenceChar && fence.len >= fenceLen && fence.isClosing) {
        fenceChar = null;
      }
    } else if (fence && !(fence.char === '`' && fence.hasBacktickInInfo) && i < lines.length - 1) {
      fenceChar = fence.char;
      fenceLen = fence.len;
      lines[i] = ' '.repeat(line.length);
    } else {
      lines[i] = blankInlineCode(line);
    }
  }

  return lines.join('\n');
}

function parseFence(line: string) {
  let i = 0;
  while (i < 3 && line[i] === ' ') i++;
  const char = line[i];
  if (char !== '`' && char !== '~') return null;
  const start = i;
  while (line[i] === char) i++;
  const len = i - start;
  if (len < 3) return null;
  const rest = line.slice(i);
  return {
    char,
    len,
    hasBacktickInInfo: rest.includes('`'),
    isClosing: /^[ \t\r]*$/.test(rest),
  };
}

function blankInlineCode(line: string): string {
  const first = line.indexOf('`');
  if (first === -1) return line;

  const runs: Array<{ start: number; len: number }> = [];
  const byLen = new Map<number, number[]>();
  for (let i = first; i !== -1; i = line.indexOf('`', i)) {
    const start = i;
    while (line[i] === '`') i++;
    const len = i - start;
    const list = byLen.get(len);
    if (list) list.push(runs.length);
    else byLen.set(len, [runs.length]);
    runs.push({ start, len });
  }
  if (runs.length < 2) return line;

  const cursor = new Map<number, number>();
  let out = '';
  let pos = 0;
  for (let i = 0; i < runs.length;) {
    const open = runs[i]!;
    const indices = byLen.get(open.len)!;
    let c = cursor.get(open.len) ?? 0;
    while (c < indices.length && indices[c]! <= i) c++;
    cursor.set(open.len, c);
    if (c < indices.length) {
      const closeIndex = indices[c]!;
      const close = runs[closeIndex]!;
      const end = close.start + close.len;
      out += line.slice(pos, open.start) + ' '.repeat(end - open.start);
      pos = end;
      i = closeIndex + 1;
    } else {
      i++;
    }
  }
  return pos === 0 ? line : out + line.slice(pos);
}

function codePoint(char: string): string {
  return `U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`;
}

/** `U+200B U+200C (24 characters)` for a run of characters that are not drawn. */
function codePoints(run: string): string {
  const unique = new Set<string>();
  let count = 0;
  for (const c of run) {
    unique.add(c);
    count++;
  }
  const list = [...unique].map(codePoint).join(' ');
  return list + (count > 1 ? ` (${count} characters)` : '');
}

/** Warn when the files of `skill` hide text from a reader. */
export function warnHiddenContent(skill: string, files: HashedFile[]): void {
  const found = findHiddenContent(files);
  if (found.length > 0) warn(diagnostics.SKILLS_HIDDEN_CONTENT({ skill, found }));
}

/** Warn when the files in `skillDir` hide text from a reader, reading within scan budgets. */
export async function warnHiddenContentInDir(skill: string, skillDir: string): Promise<void> {
  const found = await findHiddenContentInDir(skillDir);
  if (found.length > 0) warn(diagnostics.SKILLS_HIDDEN_CONTENT({ skill, found }));
}
