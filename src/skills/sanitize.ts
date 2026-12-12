/**
 * Sanitize untrusted strings before terminal output (CWE-150 escape injection defense)
 * and sanitize skill names into safe filesystem directory names.
 */

let graphemeSegmenter: Intl.Segmenter | undefined;

function getGraphemeSegmenter(): Intl.Segmenter {
  return (graphemeSegmenter ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' }));
}

/**
 * Strip all terminal escape sequences and dangerous control characters from untrusted input.
 * Parses in a single O(n) pass with cached terminator positions so repeated unterminated
 * OSC/DCS/PM/APC introducers cannot cause quadratic backtracking.
 */
export function stripTerminalEscapes(str: string): string {
  const len = str.length;
  let out = '';
  let chunkStart = 0;
  // -2 = not searched yet, -1 = none remaining in the tail of the string.
  let nextBel = -2;
  let nextSt = -2;

  for (let i = 0; i < len;) {
    const code = str.charCodeAt(i);

    if (code === 0x1b) {
      if (i > chunkStart) out += str.slice(chunkStart, i);

      if (i + 1 >= len) {
        i += 1;
        chunkStart = i;
        continue;
      }

      const next = str.charCodeAt(i + 1);

      if (next === 0x5d) {
        // OSC: ESC ] ... terminated by BEL (\x07) or ST (ESC \)
        const start = i + 2;
        if (nextBel !== -1 && nextBel < start) {
          nextBel = str.indexOf('\x07', start);
        }
        if (nextSt !== -1 && nextSt < start) {
          nextSt = str.indexOf('\x1b\\', start);
        }

        if (nextBel !== -1 && (nextSt === -1 || nextBel < nextSt)) {
          i = nextBel + 1;
        } else if (nextSt !== -1) {
          i = nextSt + 2;
        } else {
          // Unterminated OSC: strip the two-byte introducer ESC ]
          i = start;
        }
        chunkStart = i;
        continue;
      }

      if (next === 0x50 || next === 0x5e || next === 0x5f) {
        // DCS (ESC P), PM (ESC ^), APC (ESC _): ... terminated by ST (ESC \)
        const start = i + 2;
        if (nextSt !== -1 && nextSt < start) {
          nextSt = str.indexOf('\x1b\\', start);
        }

        i = nextSt !== -1 ? nextSt + 2 : start;
        chunkStart = i;
        continue;
      }

      if (next === 0x5b) {
        // CSI: ESC [ followed by parameter (0x30-0x3f), intermediate (0x20-0x2f), final (0x40-0x7e)
        let j = i + 2;
        while (j < len) {
          const c = str.charCodeAt(j);
          if (c < 0x30 || c > 0x3f) break;
          j++;
        }
        while (j < len) {
          const c = str.charCodeAt(j);
          if (c < 0x20 || c > 0x2f) break;
          j++;
        }
        if (j < len) {
          const c = str.charCodeAt(j);
          if (c >= 0x40 && c <= 0x7e) {
            i = j + 1;
            chunkStart = i;
            continue;
          }
        }
        // Unterminated or malformed CSI: strip the two-byte introducer ESC [
        i += 2;
        chunkStart = i;
        continue;
      }

      if (next >= 0x20 && next <= 0x7e) {
        // Simple two-byte escape sequence (e.g. DECSC/DECRC/RIS)
        i += 2;
        chunkStart = i;
        continue;
      }

      // Lone ESC followed by control/non-ASCII char: strip only ESC so the next
      // character is handled independently and cannot rebuild an escape sequence.
      i += 1;
      chunkStart = i;
      continue;
    }

    // Strip C1 control codes (0x80-0x9f) and C0/DEL control chars except tab (\x09) and newline (\x0a)
    if ((code <= 0x1f && code !== 0x09 && code !== 0x0a) || (code >= 0x7f && code <= 0x9f)) {
      if (i > chunkStart) out += str.slice(chunkStart, i);
      i += 1;
      chunkStart = i;
      continue;
    }

    i += 1;
  }

  if (chunkStart === 0) return str;
  if (chunkStart < len) out += str.slice(chunkStart);
  return out;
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
  for (const { segment } of getGraphemeSegmenter().segment(cleaned)) {
    byteLength += Buffer.byteLength(segment);
    if (byteLength > 255) break;
    result += segment;
  }
  return result.replace(/-+$/, '');
}

/**
 * Trim leading and trailing dots and hyphens in one pass. The equivalent
 * `/^[.\-]+|[.\-]+$/g` retries the trailing branch at every character, which is
 * quadratic on a long run of dots inside an untrusted skill name (#3026).
 */
function trimDotsAndHyphens(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && (value.charCodeAt(start) === 0x2e || value.charCodeAt(start) === 0x2d)) {
    start++;
  }
  while (
    end > start &&
    (value.charCodeAt(end - 1) === 0x2e || value.charCodeAt(end - 1) === 0x2d)
  ) {
    end--;
  }
  return start === 0 && end === value.length ? value : value.slice(start, end);
}

/**
 * Sanitize a skill name into a kebab-case directory name safe against path traversal.
 */
export function sanitizeName(name: string): string {
  // Normalize to NFC first so composed and decomposed forms (e.g. macOS NFD paths) map identically.
  const normalized = name.toLowerCase().normalize('NFC');
  // Replace path separators, spaces, and special chars with hyphens; trim leading/trailing dots/hyphens.
  const sanitized = trimDotsAndHyphens(normalized.replace(/[^a-z0-9._]+/g, '-'));

  // Preserve non-ASCII script names so distinct non-Latin skills do not collide in one folder.
  if (/[a-z0-9]/.test(sanitized)) {
    return sanitized.substring(0, 255);
  }
  return sanitizeNonAsciiName(normalized) || sanitized.substring(0, 255) || 'unnamed-skill';
}
