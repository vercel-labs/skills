/**
 * Sanitize untrusted strings before terminal output.
 *
 * Strips ALL terminal escape sequences from a string, including:
 *   - CSI sequences  (ESC [ ... final_byte)    — cursor movement, screen clear, SGR colors
 *   - OSC sequences  (ESC ] ... BEL/ST)         — window title, hyperlinks
 *   - Simple escapes (ESC followed by one char)  — e.g. ESC 7 (save cursor)
 *   - C1 control codes (0x80–0x9F)
 *   - Raw control characters (BEL, BS, etc.)     — except \t and \n which are safe
 *
 * This defends against CWE-150 (terminal escape injection) where
 * untrusted data (e.g., skill name/description from SKILL.md frontmatter
 * or remote APIs) could clear the screen, move the cursor, change the
 * window title, or render attacker-controlled text that looks like
 * legitimate CLI output.
 */

// CSI sequences: ESC[ followed by parameter bytes (0x30-0x3F), intermediate bytes (0x20-0x2F), and a final byte (0x40-0x7E)
const CSI_RE = /\x1b\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]/g;

// OSC sequences: ESC] ... terminated by BEL (\x07) or ST (ESC\)
const OSC_RE = /\x1b\][\s\S]*?(?:\x07|\x1b\\)/g;

// DCS, PM, APC sequences: ESC P|^|_ ... terminated by ST (ESC\)
const DCS_PM_APC_RE = /\x1b[P^_][\s\S]*?(?:\x1b\\)/g;

// Simple two-byte escape sequences: ESC followed by a single char in 0x20-0x7E range
// Includes ESC 7 (DECSC), ESC 8 (DECRC), ESC c (RIS), ESC M (RI), etc.
const SIMPLE_ESC_RE = /\x1b[\x20-\x7e]/g;

// C1 control codes (0x80-0x9F) — used as 8-bit equivalents of ESC sequences
const C1_RE = /[\x80-\x9f]/g;

// Raw control characters except tab (\x09) and newline (\x0a)
// Includes BEL (\x07), BS (\x08), CR (\x0d), leftover ESC (\x1b), and others
const CONTROL_RE = /[\x00-\x08\x0b-\x1f\x7f]/g;

/**
 * Strip all terminal escape sequences and dangerous control characters
 * from a string.
 *
 * Safe for use on untrusted input before printing to the terminal.
 */
export function stripTerminalEscapes(str: string): string {
  return str
    .replace(OSC_RE, '') // OSC first (longest match)
    .replace(DCS_PM_APC_RE, '') // DCS/PM/APC
    .replace(CSI_RE, '') // CSI sequences
    .replace(SIMPLE_ESC_RE, '') // Simple ESC+char
    .replace(C1_RE, '') // C1 control codes
    .replace(CONTROL_RE, ''); // Raw control chars (keep \t \n)
}

/**
 * Sanitize a skill metadata string (name, description, etc.) for safe terminal display.
 *
 * In addition to stripping escape sequences, this also trims whitespace and
 * collapses internal newlines into spaces (skill names/descriptions should
 * be single-line when displayed).
 */
export function sanitizeMetadata(str: string): string {
  return stripTerminalEscapes(str)
    .replace(/[\r\n]+/g, ' ')
    .trim();
}

/**
 * Sanitizes a filename/directory name to prevent path traversal attacks
 * and ensures it follows kebab-case convention
 * @param name - The name to sanitize
 * @returns Sanitized name safe for use as a directory name
 */
export function sanitizeName(name: string): string {
  // Normalize to NFC first so composed and decomposed forms (e.g. macOS NFD paths)
  // take the same branch and map to one folder.
  const normalized = name.toLowerCase().normalize('NFC');
  const sanitized = normalized
    // Replace any sequence of characters that are NOT lowercase letters (a-z),
    // digits (0-9), dots (.), or underscores (_) with a single hyphen.
    // This converts spaces, special chars, and path traversal attempts (../) into hyphens.
    .replace(/[^a-z0-9._]+/g, '-')
    // Remove leading/trailing dots and hyphens to prevent hidden files (.) and
    // ensure clean directory names. The pattern matches:
    // - ^[.\-]+ : one or more dots or hyphens at the start
    // - [.\-]+$ : one or more dots or hyphens at the end
    .replace(/^[.\-]+|[.\-]+$/g, '');

  // Without this, every name written only in another script would share one folder.
  const nonAscii = /[a-z0-9]/.test(sanitized) ? '' : sanitizeNonAsciiName(normalized);

  // Limit to 255 chars (common filesystem limit), fallback to 'unnamed-skill' if empty
  return nonAscii || sanitized.substring(0, 255) || 'unnamed-skill';
}

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/**
 * Folder name for a skill name without ASCII letters or digits, such as "代码审查".
 * Keeps letters, combining marks and numbers of any script, so path separators, dots and
 * control characters still cannot reach the path. Returns '' when nothing is left.
 */
function sanitizeNonAsciiName(normalized: string): string {
  const cleaned = normalized
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, '-')
    // Drop leading hyphens and combining marks that have no base character to attach to.
    .replace(/(^|-)[\p{M}-]+/gu, '$1');

  // Filesystems limit names to 255 bytes, and these characters take 2 to 4 each.
  // Walk by grapheme cluster so truncation does not split a base character from its marks.
  let result = '';
  let bytes = 0;
  for (const { segment } of GRAPHEME_SEGMENTER.segment(cleaned)) {
    bytes += Buffer.byteLength(segment);
    if (bytes > 255) break;
    result += segment;
  }
  return result.replace(/-+$/, '');
}
