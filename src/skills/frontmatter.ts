import { parse as parseYaml, stringify } from 'yaml';
import { frontmatterOffset, matchFrontmatter, tryFastParseSimpleYaml } from './frontmatter-fast.ts';

/**
 * Minimal frontmatter parser. Only supports YAML (the `---` delimiter).
 * Does NOT support `---js` / `---javascript` to avoid eval()-based RCE
 * that exists in gray-matter's built-in JS engine.
 */
export function parseFrontmatter(raw: string): {
  data: Record<string, unknown>;
  content: string;
} {
  const matched = matchFrontmatter(raw);
  if (!matched) return { data: {}, content: raw };
  const fast = tryFastParseSimpleYaml(matched.yamlBody);
  if (fast !== null) return { data: fast, content: matched.content };
  const data = (parseYaml(matched.yamlBody) as Record<string, unknown>) ?? {};
  return { data, content: matched.content };
}

export function setFrontmatterName(raw: string, name: string): string {
  const offset = frontmatterOffset(raw);
  const tail = raw.slice(offset);
  const match = tail.match(/^(---(\r?\n))([\s\S]*?)(\r?\n---(?:\r?\n|$))/);
  if (!match) return raw;

  const [fullMatch, openDelimiter, eol, yamlBody, closeDelimiter] = match as unknown as [
    string,
    string,
    string,
    string,
    string,
  ];
  const nameLine = stringify({ name }).trimEnd();
  const lines = yamlBody.split(/\r?\n/);
  const nameIndex = lines.findIndex((line) => /^name\s*:/.test(line));

  if (nameIndex === -1) {
    lines.unshift(nameLine);
  } else {
    let endIndex = nameIndex + 1;
    while (endIndex < lines.length && /^[ \t]/.test(lines[endIndex]!)) {
      endIndex++;
    }
    lines.splice(nameIndex, endIndex - nameIndex, nameLine);
  }

  return (
    raw.slice(0, offset) +
    openDelimiter +
    lines.join(eol) +
    closeDelimiter +
    tail.slice(fullMatch.length)
  );
}
