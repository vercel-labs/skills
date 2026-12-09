import { realpath } from 'fs/promises';
import { relative, resolve, sep } from 'path';
import type { Diagnostic } from 'nostics';
import { parseDocument, type Document } from 'yaml';
import { agents as agentConfigs } from '../agents/definitions.ts';
import type * as T from '../api/types.ts';
import { diagnostics as d } from '../diagnostics.ts';
import { sanitizeMetadata, stripTerminalEscapes } from '../skills/sanitize.ts';

type K<S extends string> = S extends `${infer A} ${infer B}` ? A | K<B> : S;
export type ConfigLayer = 'local' | 'global' | 'file';
export const GLOBAL_ONLY_KEYS = new Set<string>(['scope', 'telemetry', 'audit']);
export const isGlobalOnlyKeyPath = (key: string) => GLOBAL_ONLY_KEYS.has(key.split('.')[0]!);
const TOP_STR =
  'scope telemetry mode lockfile gitignore audit fullDepth includeInternal duplicates symlinks agents';
const PATH_STR =
  'scope telemetry mode lockfile gitignore audit audit.enabled audit.exclude fullDepth includeInternal duplicates symlinks agents.include agents.exclude agents.default';
export const TOP_LEVEL_CONFIG_KEYS = TOP_STR.split(' ') as readonly K<typeof TOP_STR>[];
export const AUDIT_SUBKEYS = ['enabled', 'exclude'] as const;
export const AGENTS_SUBKEYS = ['include', 'exclude', 'default'] as const;
export const CONFIG_KEY_PATHS = PATH_STR.split(' ') as readonly K<typeof PATH_STR>[];
export type ConfigKeyPath = (typeof CONFIG_KEY_PATHS)[number];
export type NormalizedAuditConfig = { enabled: boolean; exclude: readonly string[] };
export type ValidatedConfig = { config: T.SkillsConfig; warnings: Diagnostic<unknown>[] };
export const DEFAULT_CONFIG_VALUES = Object.freeze({
  scope: 'project' as T.Scope,
  telemetry: true,
  mode: 'auto' as T.InstallMode,
  lockfile: true,
  gitignore: 'auto' as T.GitignoreMode,
  audit: Object.freeze({ enabled: true, exclude: Object.freeze([] as readonly string[]) }),
  fullDepth: false,
  includeInternal: false,
  duplicates: 'first' as 'first' | 'error',
  symlinks: 'follow' as 'follow' | 'reject',
  agents: Object.freeze({} as T.AgentsConfig),
});
export const CONFIG_ENUM_SPECS: Record<string, { values: readonly string[]; expected: string }> = {
  scope: { values: ['project', 'global'], expected: "'project' or 'global'" },
  mode: { values: ['auto', 'symlink', 'copy'], expected: "'auto', 'symlink', or 'copy'" },
  duplicates: { values: ['first', 'error'], expected: "'first' or 'error'" },
  symlinks: { values: ['follow', 'reject'], expected: "'follow' or 'reject'" },
};
const BOOL_KEYS = new Set(['telemetry', 'lockfile', 'fullDepth', 'includeInternal']);
const BOOL_EXP = 'a boolean (true or false)';
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export const parseYamlDoc = (path: string, content: string): Document => {
  const doc: Document = parseDocument(content, { prettyErrors: false });
  if (doc.errors.length) {
    const e = doc.errors[0]!;
    throw d.SKILLS_CONFIG_PARSE_ERROR({
      path,
      line: e.linePos?.[0]?.line,
      col: e.linePos?.[0]?.col,
      detail: stripTerminalEscapes(e.message).replace(/\s+/g, ' ').trim(),
    });
  }
  return doc;
};
export const assertLocalInside = async (path: string, base: string): Promise<string> => {
  const [baseDir, target] = await Promise.all([
    realpath(base).catch(() => resolve(base)),
    realpath(path).catch(() => null),
  ]);
  const rel = target ? relative(baseDir, target) : '..';
  if (!target || rel.startsWith('..') || rel.includes(`${sep}..${sep}`) || rel === '..')
    throw d.SKILLS_CONFIG_PARSE_ERROR({
      path,
      detail: 'local config symlink points outside the project directory',
    });
  return target;
};
export function validateRawConfig(
  raw: unknown,
  { path, layer }: { path: string; layer: ConfigLayer }
): ValidatedConfig {
  const w: Diagnostic<unknown>[] = [];
  if (raw == null) return { config: {}, warnings: w };
  if (!isObj(raw))
    throw d.SKILLS_CONFIG_PARSE_ERROR({
      path,
      detail: 'config root must be a YAML mapping (object)',
    });
  const cfg: T.SkillsConfig = {};
  const validTop = [...TOP_LEVEL_CONFIG_KEYS];
  const bad = (key: string, expected: string) =>
    w.push(d.SKILLS_CONFIG_INVALID_VALUE({ path, key, expected }));
  const unk = (key: string, valid: string[]) =>
    w.push(d.SKILLS_CONFIG_UNKNOWN_KEY({ path, key, valid }));
  const strArr = (v: unknown, key: string) =>
    Array.isArray(v) && !v.some((i) => typeof i !== 'string' || !i.trim())
      ? v.map((i) => i.trim())
      : (bad(key, 'an array of non-empty strings'), undefined);
  const walkSub = (
    p: string,
    o: Record<string, unknown>,
    ok: readonly string[],
    fn: (k: string, v: unknown) => void
  ) =>
    Object.entries(o).forEach(([sk, sv]) =>
      ok.includes(sk)
        ? fn(sk, sv)
        : unk(
            `${p}.${sanitizeMetadata(sk)}`,
            ok.map((k) => `${p}.${k}`)
          )
    );
  for (const [k, v] of Object.entries(raw)) {
    if (!validTop.includes(k as (typeof TOP_LEVEL_CONFIG_KEYS)[number]))
      unk(sanitizeMetadata(k), validTop);
    else if (layer === 'local' && GLOBAL_ONLY_KEYS.has(k))
      w.push(d.SKILLS_CONFIG_LOCAL_KEY_IGNORED({ path, key: k }));
    else if (v == null) bad(k, 'a non-null value (omit the key to use the default)');
    else if (CONFIG_ENUM_SPECS[k])
      typeof v === 'string' && CONFIG_ENUM_SPECS[k]!.values.includes(v)
        ? ((cfg as Record<string, unknown>)[k] = v)
        : bad(k, CONFIG_ENUM_SPECS[k]!.expected);
    else if (BOOL_KEYS.has(k))
      typeof v === 'boolean' ? ((cfg as Record<string, unknown>)[k] = v) : bad(k, BOOL_EXP);
    else if (k === 'gitignore')
      v === 'auto' || v === true
        ? (cfg.gitignore = 'auto')
        : v === 'always' || v === false
          ? (cfg.gitignore = v)
          : bad(k, "'auto', 'always', true, or false");
    else if (k === 'audit') {
      if (typeof v === 'boolean') cfg.audit = v;
      else if (!isObj(v)) bad(k, 'a boolean or { enabled?: boolean, exclude?: string[] }');
      else {
        const obj: T.AuditConfig = {};
        walkSub('audit', v, AUDIT_SUBKEYS, (sk, sv) => {
          if (sk === 'enabled')
            typeof sv === 'boolean' ? (obj.enabled = sv) : bad('audit.enabled', BOOL_EXP);
          else {
            const list = strArr(sv, 'audit.exclude');
            if (list) obj.exclude = list;
          }
        });
        if (Object.keys(obj).length) cfg.audit = obj;
      }
    } else if (k === 'agents') {
      if (!isObj(v)) bad(k, 'a mapping with include, exclude, and/or default agent lists');
      else {
        const obj: T.AgentsConfig = {};
        walkSub('agents', v, AGENTS_SUBKEYS, (sk, sv) => {
          const list = strArr(sv, `agents.${sk}`);
          if (!list) return;
          const invalid = list
            .filter((id) => !Object.hasOwn(agentConfigs, id))
            .map(sanitizeMetadata);
          invalid.length
            ? w.push(
                d.SKILLS_CONFIG_INVALID_AGENTS({
                  path,
                  key: `agents.${sk}`,
                  invalid,
                  valid: Object.keys(agentConfigs),
                })
              )
            : (obj[sk as keyof T.AgentsConfig] = [...new Set(list)]);
        });
        if (Object.keys(obj).length) cfg.agents = obj;
      }
    }
  }
  return { config: cfg, warnings: w };
}
export const normalizeAuditFields = (v: boolean | T.AuditConfig | undefined): T.AuditConfig =>
  v === undefined
    ? {}
    : typeof v === 'boolean'
      ? { enabled: v }
      : {
          ...(v.enabled !== undefined && { enabled: v.enabled }),
          ...(v.exclude !== undefined && { exclude: [...v.exclude] }),
        };
export const isAuditExcluded = (
  exclude: readonly string[] | undefined,
  ownerRepo: string,
  skillSlug?: string
): boolean => {
  const repo = ownerRepo.toLowerCase();
  const skill = skillSlug?.toLowerCase();
  return !!exclude?.some((raw) => {
    const e = raw.trim().toLowerCase();
    const at = e.indexOf('@');
    return (
      !!e &&
      (at === -1
        ? e === repo
        : skill !== undefined &&
          e.slice(0, at) === repo &&
          (e.slice(at + 1) === '*' || e.slice(at + 1) === skill))
    );
  });
};
