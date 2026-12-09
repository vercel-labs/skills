const FRONTMATTER_RE = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;
const SIMPLE_KEY_RE = /^([A-Za-z_][A-Za-z0-9_.-]*):(?:[ ]+(.*))?$/;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const YAML_LEADING_INDICATOR_RE = /^[-?:,[\]{}#&*!|>'"%@`]/;
const YAML_KEYWORD_RE = /^(?:true|false|null|~|yes|no|on|off)$/i;
const YAML_NUMBER_LIKE_RE = /^[+-]?(?:\d|\.\d|0x|0o|\.inf|\.nan)/i;

const BAIL = Symbol('bail');

function parseSimpleScalar(raw: string): string | boolean | typeof BAIL {
  const val = raw.trimEnd();
  if (val.length === 0) return BAIL;

  const first = val[0]!;
  if (first === '"') {
    if (val.length < 2 || val[val.length - 1] !== '"') return BAIL;
    const inner = val.slice(1, -1);
    if (inner.includes('"') || inner.includes('\\')) return BAIL;
    return inner;
  }
  if (first === "'") {
    if (val.length < 2 || val[val.length - 1] !== "'") return BAIL;
    const inner = val.slice(1, -1);
    if (inner.includes("'")) return BAIL;
    return inner;
  }

  if (
    YAML_LEADING_INDICATOR_RE.test(val) ||
    val.includes(': ') ||
    val.includes(' #') ||
    val.endsWith(':') ||
    val === '---' ||
    val === '...'
  ) {
    return BAIL;
  }

  if (val === 'true') return true;
  if (val === 'false') return false;
  if (YAML_KEYWORD_RE.test(val) || YAML_NUMBER_LIKE_RE.test(val)) return BAIL;

  return val;
}

/**
 * Conservative fast-path parser for simple flat (or 1-level nested) YAML
 * frontmatter. Returns `null` for anything that needs the full YAML parser
 * (multiline blocks, arrays, comments, escapes, numbers, flow syntax, etc.).
 */
export function tryFastParseSimpleYaml(body: string): Record<string, unknown> | null {
  if (body.includes('\t')) return null;

  const lines = body.split(/\r?\n/);
  const result: Record<string, unknown> = {};
  let currentMap: Record<string, unknown> | null = null;
  let currentMapHasKeys = false;
  let currentMapIndent = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === '') continue;

    let indent = 0;
    while (indent < line.length && line[indent] === ' ') indent++;
    const content = line.slice(indent);
    if (content[0] === '#') return null;

    if (indent === 0) {
      if (currentMap && !currentMapHasKeys) return null;
      currentMap = null;
      currentMapHasKeys = false;
      currentMapIndent = -1;

      const match = SIMPLE_KEY_RE.exec(content);
      if (!match) return null;
      const key = match[1]!;
      if (UNSAFE_KEYS.has(key) || Object.prototype.hasOwnProperty.call(result, key)) return null;

      const rawVal = match[2];
      if (rawVal === undefined || rawVal.trim() === '') {
        currentMap = {};
        result[key] = currentMap;
      } else {
        const parsed = parseSimpleScalar(rawVal);
        if (parsed === BAIL) return null;
        result[key] = parsed;
      }
    } else {
      if (!currentMap) return null;
      if (currentMapIndent === -1) {
        currentMapIndent = indent;
      } else if (indent !== currentMapIndent) {
        return null;
      }

      const match = SIMPLE_KEY_RE.exec(content);
      if (!match || match[2] === undefined) return null;
      const key = match[1]!;
      if (UNSAFE_KEYS.has(key) || Object.prototype.hasOwnProperty.call(currentMap, key))
        return null;

      const parsed = parseSimpleScalar(match[2]);
      if (parsed === BAIL) return null;
      currentMap[key] = parsed;
      currentMapHasKeys = true;
    }
  }

  if (currentMap && !currentMapHasKeys) return null;
  return result;
}

export function matchFrontmatter(raw: string): { yamlBody: string; content: string } | null {
  const match = FRONTMATTER_RE.exec(raw);
  if (!match) return null;
  return { yamlBody: match[1]!, content: match[2] ?? '' };
}

/**
 * Async frontmatter parser that avoids loading the `yaml` package on the
 * common fast path (plain/quoted scalar frontmatter).
 */
export async function parseFrontmatterAsync(raw: string): Promise<{
  data: Record<string, unknown>;
  content: string;
}> {
  const matched = matchFrontmatter(raw);
  if (!matched) return { data: {}, content: raw };
  const fast = tryFastParseSimpleYaml(matched.yamlBody);
  if (fast !== null) return { data: fast, content: matched.content };
  const { parse: parseYaml } = await import('yaml');
  const data = (parseYaml(matched.yamlBody) as Record<string, unknown>) ?? {};
  return { data, content: matched.content };
}
