const ESCAPES = [
  /\x1b\][\s\S]*?(?:\x07|\x1b\\)/g,
  /\x1b[P^_][\s\S]*?(?:\x1b\\)/g,
  /\x1b\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]/g,
  /\x1b[\x20-\x7e]/g,
  /[\x80-\x9f]/g,
  /[\x00-\x08\x0b-\x1f\x7f]/g,
];
const SEG = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
export const stripTerminalEscapes = (str: string): string =>
  ESCAPES.reduce((s, re) => s.replace(re, ''), str);
export const sanitizeMetadata = (str: string): string =>
  stripTerminalEscapes(str)
    .replace(/[\r\n]+/g, ' ')
    .trim();
export function sanitizeName(name: string): string {
  const norm = name.toLowerCase().normalize('NFC');
  const ascii = norm.replace(/[^a-z0-9._]+/g, '-').replace(/^[.\-]+|[.\-]+$/g, '');
  if (/[a-z0-9]/.test(ascii)) return ascii.substring(0, 255);
  let out = '';
  let bytes = 0;
  for (const { segment } of SEG.segment(
    norm.replace(/[^\p{L}\p{M}\p{N}]+/gu, '-').replace(/(^|-)[\p{M}-]+/gu, '$1')
  )) {
    if ((bytes += Buffer.byteLength(segment)) > 255) break;
    out += segment;
  }
  return out.replace(/-+$/, '') || ascii.substring(0, 255) || 'unnamed-skill';
}
