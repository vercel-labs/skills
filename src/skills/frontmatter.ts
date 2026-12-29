import { isNode, parse as parseYaml, parseDocument, stringify } from 'yaml';
import { frontmatterOffset, matchFrontmatter, tryFastParseSimpleYaml } from './frontmatter-fast.ts';

/** YAML-only (`---`) frontmatter parser; rejects `---js`/`---javascript` to avoid eval RCE. */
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
  const match = tail.match(/^(---[ \t]*(\r?\n))([\s\S]*?)(\r?\n---[ \t]*(?:\r?\n|$))/);
  if (!match) return raw;

  const [fullMatch, openDelimiter, eol, yamlBody, closeDelimiter] = match as unknown as [
    string,
    string,
    string,
    string,
    string,
  ];
  const current = parseDocument(yamlBody).get('name', true);
  const value = stringify(name, { blockQuote: false, lineWidth: 0 }).trimEnd();
  let updated: string;
  if (isNode(current) && current.range) {
    const [start, end] = current.range;
    if (start === end) {
      // Insert after the colon in an empty entry, before any inline comment.
      const keyEnd = yamlBody.slice(0, start).trimEnd().length;
      updated = yamlBody.slice(0, keyEnd) + ' ' + value + yamlBody.slice(keyEnd);
    } else {
      // A block scalar's range can include the newline before the next key.
      const valueEnd = start + yamlBody.slice(start, end).trimEnd().length;
      updated = yamlBody.slice(0, start) + value + yamlBody.slice(valueEnd);
    }
  } else {
    updated = 'name: ' + value + eol + yamlBody;
  }

  return (
    raw.slice(0, offset) + openDelimiter + updated + closeDelimiter + tail.slice(fullMatch.length)
  );
}
