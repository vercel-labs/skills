/**
 * Sanitize untrusted strings before terminal output (CWE-150 escape injection defense)
 * and sanitize skill names into safe filesystem directory names.
 */

// OSC sequences: ESC] ... terminated by BEL (\x07) or ST (ESC\) — stripped first (longest match)
const OSC_RE = /\x1b\][\s\S]*?(?:\x07|\x1b\\)/g;
// DCS, PM, APC sequences: ESC P|^|_ ... terminated by ST (ESC\)
const DCS_PM_APC_RE = /\x1b[P^_][\s\S]*?(?:\x1b\\)/g;
// CSI sequences: ESC[ followed by parameter, intermediate, and final bytes
const CSI_RE = /\x1b\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]/g;
// Simple two-byte escape sequences (e.g. DECSC/DECRC/RIS)
const SIMPLE_ESC_RE = /\x1b[\x20-\x7e]/g;
// C1 control codes (8-bit equivalents of ESC sequences)
const C1_RE = /[\x80-\x9f]/g;
// Raw control characters except tab (\x09) and newline (\x0a)
const CONTROL_RE = /[\x00-\x08\x0b-\x1f\x7f]/g;

const TERMINAL_ESCAPE_PATTERNS = [OSC_RE, DCS_PM_APC_RE, CSI_RE, SIMPLE_ESC_RE, C1_RE, CONTROL_RE];

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** Strip all terminal escape sequences and dangerous control characters from untrusted input. */
export function stripTerminalEscapes(str: string): string {
  return TERMINAL_ESCAPE_PATTERNS.reduce((result, pattern) => result.replace(pattern, ''), str);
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
