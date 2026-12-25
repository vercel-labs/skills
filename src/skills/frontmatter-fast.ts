const FRONTMATTER_RE = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/;
const SIMPLE_KEY_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const UNSUPPORTED_LINE_TERMINATOR_RE = /[\r\u0085\u2028\u2029]/;
const MAX_FAST_LINE_LENGTH = 8192;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const YAML_LEADING_INDICATOR_RE = /^[-?:,[\]{}#&*!|>'"%@`]/;
const YAML_KEYWORD_RE = /^(?:true|false|null|~|yes|no|on|off)$/i;
const YAML_NULL_KEY_RE = /^null$/i;
const YAML_NUMBER_LIKE_RE = /^[+-]?(?:\d|\.\d|0x|0o|\.inf|\.nan)/i;

const BAIL = Symbol('bail');

function trimTrailingAsciiSpaces(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 32) end--;
  return end === value.length ? value : value.slice(0, end);
}

function isAsciiSpacesOnly(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) !== 32) return false;
  }
  return true;
}

/** Offset of opening `---` after optional BOM, blank lines, and HTML comments (linear scan, no ReDoS). */
export function frontmatterOffset(raw: string): number {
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

function parseSimpleKeyValue(content: string): { key: string; rawVal: string | undefined } | null {
  const colonIndex = content.indexOf(':');
  if (colonIndex <= 0) return null;

  const key = content.slice(0, colonIndex);
  if (!SIMPLE_KEY_NAME_RE.test(key) || YAML_NULL_KEY_RE.test(key)) return null;

  const afterColon = colonIndex + 1;
  if (afterColon === content.length) {
    return { key, rawVal: undefined };
  }

  if (content.charCodeAt(afterColon) !== 32) {
    return null;
  }

  let valueStart = afterColon + 1;
  while (valueStart < content.length && content.charCodeAt(valueStart) === 32) {
    valueStart++;
  }

  return { key, rawVal: content.slice(valueStart) };
}

function parseSimpleScalar(raw: string): string | boolean | typeof BAIL {
  const val = trimTrailingAsciiSpaces(raw);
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

/** Fast path for flat/1-level scalar YAML; returns `null` to fall back to `yaml`. */
export function tryFastParseSimpleYaml(body: string): Record<string, unknown> | null {
  if (body.includes('\t')) return null;

  const lines = body.split(/\r?\n/);
  const result: Record<string, unknown> = {};
  let currentMap: Record<string, unknown> | null = null;
  let currentMapHasKeys = false;
  let currentMapIndent = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.length > MAX_FAST_LINE_LENGTH || UNSUPPORTED_LINE_TERMINATOR_RE.test(line)) {
      return null;
    }
    if (isAsciiSpacesOnly(line)) continue;

    let indent = 0;
    while (indent < line.length && line[indent] === ' ') indent++;
    const content = line.slice(indent);
    if (content[0] === '#') return null;

    if (indent === 0) {
      if (currentMap && !currentMapHasKeys) return null;
      currentMap = null;
      currentMapHasKeys = false;
      currentMapIndent = -1;

      const parsedLine = parseSimpleKeyValue(content);
      if (!parsedLine) return null;
      const { key, rawVal } = parsedLine;
      if (UNSAFE_KEYS.has(key) || Object.prototype.hasOwnProperty.call(result, key)) return null;

      if (rawVal === undefined || isAsciiSpacesOnly(rawVal)) {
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

      const parsedLine = parseSimpleKeyValue(content);
      if (!parsedLine || parsedLine.rawVal === undefined) return null;
      const { key, rawVal } = parsedLine;
      if (UNSAFE_KEYS.has(key) || Object.prototype.hasOwnProperty.call(currentMap, key))
        return null;

      const parsed = parseSimpleScalar(rawVal);
      if (parsed === BAIL) return null;
      currentMap[key] = parsed;
      currentMapHasKeys = true;
    }
  }

  if (currentMap && !currentMapHasKeys) return null;
  return result;
}

export function matchFrontmatter(raw: string): { yamlBody: string; content: string } | null {
  const offset = frontmatterOffset(raw);
  const match = FRONTMATTER_RE.exec(offset === 0 ? raw : raw.slice(offset));
  if (!match) return null;
  return { yamlBody: match[1]!, content: match[2] ?? '' };
}

/** Parse frontmatter without loading `yaml` on the scalar fast path. */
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
