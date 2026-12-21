/** Terminal escape sanitization (CWE-150) and safe skill directory naming. */

let graphemeSegmenter: Intl.Segmenter | undefined;

function getGraphemeSegmenter(): Intl.Segmenter {
  return (graphemeSegmenter ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' }));
}

/** Strip terminal escapes/control chars in one O(n) pass with cached terminators to prevent quadratic backtracking. */
export function stripTerminalEscapes(str: string): string {
  const len = str.length;
  let out = '';
  let chunkStart = 0;
  // -2 = unsearched, -1 = none left.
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
          // Unterminated OSC: drop ESC ].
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
        // Unterminated CSI: drop ESC [
        i += 2;
        chunkStart = i;
        continue;
      }

      if (next >= 0x20 && next <= 0x7e) {
        // Two-byte escape (e.g. DECSC/DECRC/RIS)
        i += 2;
        chunkStart = i;
        continue;
      }

      // Drop lone ESC so the next char cannot reform an escape sequence.
      i += 1;
      chunkStart = i;
      continue;
    }

    // Strip C0/DEL/C1 controls except tab (0x09) and LF (0x0a).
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

export function sanitizeMetadata(str: string): string {
  return stripTerminalEscapes(str)
    .replace(/[\r\n]+/g, ' ')
    .trim();
}

/** Non-ASCII folder name (e.g. "代码审查"), truncated to 255 UTF-8 bytes on grapheme boundaries. */
function sanitizeNonAsciiName(normalized: string): string {
  const cleaned = normalized
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, '-')
    // Drop leading hyphens and orphan combining marks.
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

/** Trim leading and trailing dots and hyphens by index, so a long run cannot cost quadratic time. */
function trimDotsAndHyphens(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end) {
    const code = value.charCodeAt(start);
    if (code !== 0x2e && code !== 0x2d) break;
    start++;
  }
  while (end > start) {
    const code = value.charCodeAt(end - 1);
    if (code !== 0x2e && code !== 0x2d) break;
    end--;
  }
  return start === 0 && end === value.length ? value : value.slice(start, end);
}

/** Sanitize a skill name into a traversal-safe kebab-case folder name. */
export function sanitizeName(name: string): string {
  // Normalize to NFC so macOS NFD paths match NFC names.
  const normalized = name.toLowerCase().normalize('NFC');
  const sanitized = trimDotsAndHyphens(normalized.replace(/[^a-z0-9._]+/g, '-'));

  // Keep non-ASCII script names distinct.
  if (/[a-z0-9]/.test(sanitized)) {
    return sanitized.substring(0, 255);
  }
  return sanitizeNonAsciiName(normalized) || sanitized.substring(0, 255) || 'unnamed-skill';
}
