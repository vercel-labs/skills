import { diagnostics, warn } from '../diagnostics.ts';
import type { HashedFile } from './hash.ts';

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

const MARKDOWN_FILE = /\.(?:md|mdx|markdown)$/i;

// Fenced code blocks (to their closing fence, or the end of the file) and code
// spans render as written, so a comment inside them is visible.
const CODE =
  /^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[`~]*[ \t]*$|(?![\s\S]))|(`+)[^`\n][^\n]*?\2(?!`)/gm;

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

// Embeddings, overrides and isolates reorder what is displayed (Trojan Source).
const BIDI = /[\u202A-\u202E\u2066-\u2069]+/g;
// One finding per line, however many controls it has.
const BIDI_LINE = new RegExp(`.*${BIDI.source}.*`, 'g');

// One character that takes no space cannot hide a message, and a lone ZWNJ or
// ZWJ is part of Arabic, Persian and Indic words and of emoji. A run can.
const INVISIBLE = /[\u200B-\u200D\u2060-\u2064\uFEFF\u180E\u3164\uFFA0]{2,}/g;

// Any of the characters above, plus LRM and RLM, inside text that is shown.
const UNDRAWN =
  /[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF\u180E\u3164\uFFA0\uFE00-\uFE0F\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;

/**
 * Find text in `files` that is hidden from a reader. Binary files are skipped,
 * and comments are only looked for in Markdown files, outside code.
 */
export function findHiddenContent(files: HashedFile[]): HiddenContent[] {
  const found: Array<HiddenContent & { index: number }> = [];
  for (const { path, content } of files) {
    if (typeof content !== 'string' && content.includes(0)) continue;
    const text = content.toString();
    const add = (kind: HiddenContentKind, index: number, hidden: string) =>
      found.push({
        path,
        line: text.slice(0, index).split('\n').length,
        kind,
        text: hidden.replace(UNDRAWN, (c) => `<${codePoint(c)}>`),
        index,
      });

    if (MARKDOWN_FILE.test(path)) {
      // Blank out code, keeping offsets, so matches index into `text`.
      const prose = text.replace(CODE, (code) => code.replace(/[^\n]/g, ' '));
      for (const match of prose.matchAll(HTML_COMMENT)) {
        const comment = text.slice(...match.indices![1]!).trim();
        if (comment) add('html-comment', match.index, comment);
      }
      for (const match of prose.matchAll(MARKDOWN_COMMENT)) {
        const title = match.indices!.slice(1).find(Boolean)!;
        add('markdown-comment', match.index, text.slice(...title));
      }
    }

    for (const match of text.matchAll(TAGS)) {
      const run = match[2]!;
      if (match[1] && FLAG_TAGS.test(run)) continue;
      const ascii = String.fromCharCode(
        ...[...run].map((c) => c.codePointAt(0)! - 0xe0000).filter((c) => c >= 0x20 && c < 0x7f)
      );
      add('unicode-tags', match.index + match[1]!.length, ascii || codePoints(run));
    }
    for (const match of text.matchAll(SELECTORS)) {
      if (!/[\u{E0100}-\u{E01EF}]/u.test(match[0])) continue;
      const bytes = [...match[0]].map((c) => {
        const code = c.codePointAt(0)!;
        return code <= 0xfe0f ? code - 0xfe00 : code - 0xe0100 + 16;
      });
      add('variation-selectors', match.index, Buffer.from(bytes).toString());
    }
    for (const match of text.matchAll(BIDI_LINE)) {
      const controls = match[0].match(BIDI)!.join('');
      add('bidi-controls', match.index + match[0].search(BIDI), codePoints(controls));
    }
    for (const match of text.matchAll(INVISIBLE)) {
      add('invisible-characters', match.index, codePoints(match[0]));
    }
  }
  return found
    .sort((a, b) => (a.path === b.path ? a.index - b.index : a.path < b.path ? -1 : 1))
    .map(({ index: _, ...hidden }) => hidden);
}

function codePoint(char: string): string {
  return `U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`;
}

/** `U+200B U+200C (24 characters)` for a run of characters that are not drawn. */
function codePoints(run: string): string {
  const chars = [...run];
  const unique = [...new Set(chars)].map(codePoint).join(' ');
  return unique + (chars.length > 1 ? ` (${chars.length} characters)` : '');
}

/** Warn when the files of `skill` hide text from a reader. */
export function warnHiddenContent(skill: string, files: HashedFile[]): void {
  const found = findHiddenContent(files);
  if (found.length > 0) warn(diagnostics.SKILLS_HIDDEN_CONTENT({ skill, found }));
}
