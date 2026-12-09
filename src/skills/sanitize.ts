/**
 * Sanitize untrusted strings before terminal output (CWE-150 escape injection defense)
 * and sanitize skill names into safe filesystem directory names.
 */

/**
 * Return the index immediately after an ESC sequence starting at `start`
 * (where `str.charCodeAt(start) === 0x1b`).
 *
 * Advances strictly forward so scanning an entire string is O(n) even on
 * repeated unterminated OSC/DCS/PM/APC/CSI openers.
 */
function skipEscapeSequence(str: string, start: number): number {
  const len = str.length;
  const next = start + 1;
  if (next >= len) return len;

  const code = str.charCodeAt(next);

  // OSC: ESC ] ... terminated by BEL (\x07), ST (ESC \), or C1 ST (\x9c).
  // An unterminated OSC consumes to the end of the string.
  if (code === 0x5d) {
    for (let j = next + 1; j < len; j++) {
      const c = str.charCodeAt(j);
      if (c === 0x07 || c === 0x9c) return j + 1;
      if (c === 0x1b && j + 1 < len && str.charCodeAt(j + 1) === 0x5c) return j + 2;
    }
    return len;
  }

  // DCS (ESC P), PM (ESC ^), APC (ESC _): terminated by ST (ESC \) or C1 ST (\x9c).
  // An unterminated sequence consumes to the end of the string.
  if (code === 0x50 || code === 0x5e || code === 0x5f) {
    for (let j = next + 1; j < len; j++) {
      const c = str.charCodeAt(j);
      if (c === 0x9c) return j + 1;
      if (c === 0x1b && j + 1 < len && str.charCodeAt(j + 1) === 0x5c) return j + 2;
    }
    return len;
  }

  // CSI: ESC [ followed by parameter (0x30-0x3f), intermediate (0x20-0x2f),
  // and optional final byte (0x40-0x7e).
  if (code === 0x5b) {
    let j = next + 1;
    while (j < len && str.charCodeAt(j) >= 0x30 && str.charCodeAt(j) <= 0x3f) j++;
    while (j < len && str.charCodeAt(j) >= 0x20 && str.charCodeAt(j) <= 0x2f) j++;
    if (j < len && str.charCodeAt(j) >= 0x40 && str.charCodeAt(j) <= 0x7e) j++;
    return j;
  }

  // nF escape sequences: ESC + intermediate byte(s) (0x20-0x2f) + optional final byte (0x30-0x7e).
  if (code >= 0x20 && code <= 0x2f) {
    let j = next + 1;
    while (j < len && str.charCodeAt(j) >= 0x20 && str.charCodeAt(j) <= 0x2f) j++;
    if (j < len && str.charCodeAt(j) >= 0x30 && str.charCodeAt(j) <= 0x7e) j++;
    return j;
  }

  // Simple two-byte escape sequences (e.g. DECSC/DECRC/RIS): ESC + 0x30-0x7e.
  if (code >= 0x30 && code <= 0x7e) {
    return next + 1;
  }

  // Lone ESC followed by control/non-ASCII byte: drop only ESC so the next
  // byte is scanned independently and cannot rebuild an escape sequence.
  return next;
}

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** Strip all terminal escape sequences and dangerous control characters from untrusted input. */
export function stripTerminalEscapes(str: string): string {
  const len = str.length;
  let result = '';
  let chunkStart = 0;
  let i = 0;

  while (i < len) {
    const code = str.charCodeAt(i);
    let nextIndex = -1;

    if (code === 0x1b) {
      nextIndex = skipEscapeSequence(str, i);
    } else if (
      (code <= 0x1f && code !== 0x09 && code !== 0x0a) ||
      code === 0x7f ||
      (code >= 0x80 && code <= 0x9f)
    ) {
      nextIndex = i + 1;
    }

    if (nextIndex !== -1) {
      if (i > chunkStart) result += str.slice(chunkStart, i);
      i = nextIndex;
      chunkStart = i;
    } else {
      i++;
    }
  }

  if (chunkStart === 0) return str;
  if (chunkStart < len) result += str.slice(chunkStart);
  return result;
}

/** Sanitize skill metadata (name, description, etc.) for single-line terminal display. */
export function sanitizeMetadata(str: string): string {
  return stripTerminalEscapes(str)
    .replace(/[\r\n]+/g, ' ')
    .trim();
}

/**
 * Folder name for a skill name without ASCII letters or digits (e.g. "代码审查").
 * Keeps letters, combining marks, and numbers of any script while excluding path
 * separators, dots, and control characters, truncating at 255 UTF-8 bytes by grapheme cluster.
 */
function sanitizeNonAsciiName(normalized: string): string {
  const cleaned = normalized
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, '-')
    // Drop leading hyphens and combining marks that have no base character to attach to.
    .replace(/(^|-)[\p{M}-]+/gu, '$1');

  let result = '';
  let byteLength = 0;
  for (const { segment } of GRAPHEME_SEGMENTER.segment(cleaned)) {
    byteLength += Buffer.byteLength(segment);
    if (byteLength > 255) break;
    result += segment;
  }
  return result.replace(/-+$/, '');
}

/**
 * Sanitize a skill name into a kebab-case directory name safe against path traversal.
 */
export function sanitizeName(name: string): string {
  // Normalize to NFC first so composed and decomposed forms (e.g. macOS NFD paths) map identically.
  const normalized = name.toLowerCase().normalize('NFC');
  const sanitized = normalized
    // Replace path separators, spaces, and special chars with hyphens; trim leading/trailing dots/hyphens.
    .replace(/[^a-z0-9._]+/g, '-')
    .replace(/^[.\-]+|[.\-]+$/g, '');

  // Preserve non-ASCII script names so distinct non-Latin skills do not collide in one folder.
  if (/[a-z0-9]/.test(sanitized)) {
    return sanitized.substring(0, 255);
  }
  return sanitizeNonAsciiName(normalized) || sanitized.substring(0, 255) || 'unnamed-skill';
}
