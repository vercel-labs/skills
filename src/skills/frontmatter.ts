import { parse as parseYaml, stringify } from 'yaml';

export function parseFrontmatter(raw: string): { data: Record<string, unknown>; content: string } {
  const m = raw.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  return m
    ? { data: (parseYaml(m[1]!) as Record<string, unknown>) ?? {}, content: m[2] ?? '' }
    : { data: {}, content: raw };
}
export function setFrontmatterName(raw: string, name: string): string {
  const m = raw.match(/^(\uFEFF?---(\r?\n))([\s\S]*?)(\r?\n---(?:\r?\n|$))/);
  if (!m) return raw;
  const [whole, open, eol, body, close] = m as unknown as [string, string, string, string, string];
  const nameLine = stringify({ name }).trimEnd(),
    lines = body.split(/\r?\n/),
    i = lines.findIndex((l) => /^name\s*:/.test(l));
  if (i === -1) lines.unshift(nameLine);
  else {
    let end = i + 1;
    while (end < lines.length && /^[ \t]/.test(lines[end]!)) end++;
    lines.splice(i, end - i, nameLine);
  }
  return open + lines.join(eol) + close + raw.slice(whole.length);
}
