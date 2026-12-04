import { parse as parseYaml, stringify } from 'yaml';

/**
 * Byte offset of the opening `---` delimiter after an optional UTF-8 BOM,
 * blank lines, and leading HTML comment blocks (`<!-- ... -->`). Uses a linear
 * scan so adversarial whitespace or unclosed comments cannot trigger regex
 * backtracking.
 */
function frontmatterOffset(raw: string): number {
  let i = raw.startsWith('\uFEFF') ? 1 : 0;
  while (i < raw.length) {
    const ch = raw[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i++;
      continue;
    }
    if (raw.startsWith('<!--', i)) {
      const end = raw.indexOf('-->', i + 4);
      if (end === -1) return 0;
      i = end + 3;
      continue;
    }
    break;
  }
  return i === 0 || raw[i - 1] === '\n' || raw[i - 1] === '\uFEFF' ? i : 0;
}

/**
 * Minimal frontmatter parser. Only supports YAML (the `---` delimiter).
 * Does NOT support `---js` / `---javascript` to avoid eval()-based RCE
 * that exists in gray-matter's built-in JS engine.
 */
export function parseFrontmatter(raw: string): {
  data: Record<string, unknown>;
  content: string;
} {
  const offset = frontmatterOffset(raw);
  const match = raw.slice(offset).match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return { data: {}, content: raw };
  const data = (parseYaml(match[1]!) as Record<string, unknown>) ?? {};
  return { data, content: match[2] ?? '' };
}

/**
 * `raw` with its frontmatter `name` set to `name`, replacing the existing
 * value (including the continuation lines of a multi-line one) or adding it
 * first. Everything else is kept byte for byte. Without frontmatter, `raw` is
 * returned unchanged.
 */
export function setFrontmatterName(raw: string, name: string): string {
  const offset = frontmatterOffset(raw);
  const tail = raw.slice(offset);
  const match = tail.match(/^(---(\r?\n))([\s\S]*?)(\r?\n---(?:\r?\n|$))/);
  if (!match) return raw;
  const [whole, open, eol, body, close] = match as unknown as [
    string,
    string,
    string,
    string,
    string,
  ];
  const nameLine = stringify({ name }).trimEnd();
  const lines = body.split(/\r?\n/);
  const index = lines.findIndex((line) => /^name\s*:/.test(line));
  if (index === -1) {
    lines.unshift(nameLine);
  } else {
    let end = index + 1;
    while (end < lines.length && /^[ \t]/.test(lines[end]!)) end++;
    lines.splice(index, end - index, nameLine);
  }
  return raw.slice(0, offset) + open + lines.join(eol) + close + tail.slice(whole.length);
}
