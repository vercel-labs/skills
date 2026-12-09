import { randomBytes } from 'crypto';
import { existsSync } from 'fs';
import { mkdir, readFile, realpath, rename, rm, writeFile } from 'fs/promises';
import { dirname, join } from 'path';
import { isMap, parseDocument, type Document } from 'yaml';
import { agents as agentConfigs } from '../agents/definitions.ts';
import { diagnostics as d } from '../diagnostics.ts';
import { CONFIG_SCHEMA_URL } from './paths.ts';
import * as S from './schema.ts';

export function assertValidConfigKey(key: string): asserts key is S.ConfigKeyPath {
  if (!(S.CONFIG_KEY_PATHS as readonly string[]).includes(key))
    throw d.SKILLS_CONFIG_UNKNOWN_SET_KEY({ key, valid: [...S.CONFIG_KEY_PATHS] });
}
export const parseConfigSetValue = (key: S.ConfigKeyPath, raw: readonly string[]): unknown => {
  if (!raw.length) throw d.SKILLS_OPTION_REQUIRES_VALUE({ option: key, value: 'a value' });
  const bad = (expected: string) => {
    throw d.SKILLS_INVALID_OPTION_VALUE({ option: key, expected });
  };
  const one = () => (raw.length > 1 ? bad('a single value') : raw[0]!);
  const spec = S.CONFIG_ENUM_SPECS[key];
  if (spec) {
    const v = one();
    return spec.values.includes(v) ? v : bad(spec.expected);
  }
  if (key === 'gitignore') {
    const v = one().trim().toLowerCase();
    return v === 'auto' || v === 'true'
      ? 'auto'
      : v === 'always'
        ? 'always'
        : v === 'false' || v === 'never'
          ? false
          : bad("'auto', 'always', true, or false");
  }
  if (key === 'audit.exclude' || key.startsWith('agents.')) {
    const xs = [
      ...new Set(
        raw
          .flatMap((p) => p.split(','))
          .map((t) => t.trim())
          .filter(Boolean)
      ),
    ];
    if (!xs.length)
      bad(
        key === 'audit.exclude'
          ? 'one or more owner/repo or owner/repo@skill entries'
          : 'one or more valid agent IDs'
      );
    if (key.startsWith('agents.')) {
      const invalid = xs.filter((id) => !Object.hasOwn(agentConfigs, id));
      if (invalid.length)
        throw d.SKILLS_INVALID_AGENTS({ invalid, valid: Object.keys(agentConfigs) });
    }
    return xs;
  }
  const l = one().trim().toLowerCase();
  return ['true', '1', 'yes'].includes(l)
    ? true
    : ['false', '0', 'no'].includes(l)
      ? false
      : bad("'true' or 'false'");
};
const atomicWrite = async (path: string, content: string, scope: 'local' | 'global') => {
  const target = !existsSync(path)
    ? path
    : scope === 'local'
      ? await S.assertLocalInside(path, dirname(path))
      : await realpath(path).catch(() => path);
  await mkdir(dirname(target), { recursive: true });
  const tmp = join(
    dirname(target),
    `.skills-config-${process.pid}-${randomBytes(8).toString('hex')}.tmp`
  );
  try {
    await writeFile(tmp, content, { encoding: 'utf-8', flag: 'wx', mode: 0o600 });
    await rename(tmp, target);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
};
const isAuditBool = (doc: Document, parts: string[]) =>
  parts[0] === 'audit' && parts.length === 2 && typeof doc.get('audit') === 'boolean';
const editDoc = async <R>(
  path: string,
  scope: 'local' | 'global',
  fn: (doc: Document) => R
): Promise<R> => {
  const doc = existsSync(path)
    ? S.parseYamlDoc(path, await readFile(path, 'utf-8'))
    : parseDocument(`# yaml-language-server: $schema=${CONFIG_SCHEMA_URL}\n{}\n`);
  if (doc.contents === null) doc.contents = doc.createNode({});
  else if (!isMap(doc.contents))
    throw d.SKILLS_CONFIG_PARSE_ERROR({
      path,
      detail: 'config root must be a YAML mapping (object)',
    });
  const res = fn(doc);
  if (res !== false) {
    const out = doc.toString();
    await atomicWrite(path, out.endsWith('\n') ? out : `${out}\n`, scope);
  }
  return res;
};
export const setConfigValue = async (
  path: string,
  key: string,
  raw: readonly string[],
  opts: { scope: 'local' | 'global' }
): Promise<unknown> => {
  assertValidConfigKey(key);
  if (opts.scope === 'local' && S.isGlobalOnlyKeyPath(key))
    throw d.SKILLS_CONFIG_KEY_GLOBAL_ONLY({ key });
  const val = parseConfigSetValue(key, raw);
  const parts = key.split('.');
  await editDoc(path, opts.scope, (doc) => {
    if (isAuditBool(doc, parts)) doc.set('audit', doc.createNode({ enabled: doc.get('audit') }));
    doc.setIn(parts, val);
  });
  return val;
};
export const unsetConfigValue = async (
  path: string,
  key: string,
  scope: 'local' | 'global' = 'local'
): Promise<boolean> => {
  assertValidConfigKey(key);
  if (!existsSync(path)) return false;
  const parts = key.split('.');
  return editDoc(path, scope, (doc) => {
    if (isAuditBool(doc, parts))
      return parts[1] === 'enabled' ? (doc.delete('audit'), true) : false;
    if (!doc.deleteIn(parts)) return false;
    const parent = parts.length === 2 ? doc.get(parts[0]!, true) : null;
    if (isMap(parent) && !parent.items.length) doc.delete(parts[0]!);
    return true;
  });
};
export const buildStarterConfigTemplate = (scope: 'local' | 'global'): string =>
  `# yaml-language-server: $schema=${CONFIG_SCHEMA_URL}\n` +
  (scope === 'global'
    ? '# Global skills CLI configuration (~/.config/skills/config.yaml)\n# Local project settings in ./skills.config.yaml override these per key\n# (except global-only keys: scope, telemetry, audit).\n\n# Default scope for commands: project | global\n# scope: global\n\n# Send anonymous usage telemetry: true | false\n# telemetry: true\n\n# Install method: auto | symlink | copy\n# mode: auto\n\n# Manage .gitignore entries for project skills: auto | always | false\n# gitignore: auto\n\n# Security audit checks: true | false | { enabled, exclude }\n# audit:\n#   enabled: true\n#   exclude:\n#     - owner/repo\n\n'
    : '# Project skills CLI configuration (./skills.config.yaml)\n# Note: global-only keys (scope, telemetry, audit) belong in ~/.config/skills/config.yaml.\n\n# Install method: auto | symlink | copy\n# mode: auto\n\n# Update skills-lock.json on install/remove: true | false\n# lockfile: true\n\n# Manage .gitignore entries for project skills: auto | always | false\n# gitignore: auto\n\n# Strictness & discovery\n# fullDepth: false\n# includeInternal: false\n# duplicates: first   # first | error\n# symlinks: follow    # follow | reject\n\n') +
  '# Target agent rules\n# agents:\n#   include: [claude-code, codex]\n#   exclude: []\n#   default: [claude-code]\n';
export const initConfigFile = async (
  path: string,
  opts: { scope: 'local' | 'global'; force?: boolean }
): Promise<void> => {
  if (existsSync(path) && !opts.force) throw d.SKILLS_CONFIG_FILE_EXISTS({ path });
  await atomicWrite(path, buildStarterConfigTemplate(opts.scope), opts.scope);
};
