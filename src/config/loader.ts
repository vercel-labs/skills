import { existsSync } from 'fs';
import { readFile, stat } from 'fs/promises';
import { resolve } from 'path';
import type { Diagnostic } from 'nostics';
import type * as T from '../api/types.ts';
import { diagnostics as d, warn } from '../diagnostics.ts';
import { stripTerminalEscapes } from '../skills/sanitize.ts';
import { discoverConfigFile, getGlobalConfigPath, getLocalConfigPath } from './paths.ts';
import * as S from './schema.ts';

const MAX_BYTES = 256 * 1024;
const SCALARS = S.TOP_LEVEL_CONFIG_KEYS.filter(
  (k) => k !== 'audit' && k !== 'agents'
) as ReadonlyArray<Exclude<(typeof S.TOP_LEVEL_CONFIG_KEYS)[number], 'audit' | 'agents'>>;
const isTruthy = (v?: string) => !!v && ['1', 'true'].includes(v.trim().toLowerCase());
const isOptOut = (v?: string) => !!v && !['0', 'false'].includes(v.trim().toLowerCase());
const deepFreeze = <V>(v: V): V => (
  v && typeof v === 'object' && (Object.values(v).forEach(deepFreeze), Object.freeze(v)),
  v
);
export type ParsedConfigFile = {
  path: string;
  config: T.SkillsConfig;
  warnings: Diagnostic<unknown>[];
};
export type InternalLoadConfigOptions = T.LoadConfigOptions & { processEnv?: NodeJS.ProcessEnv };
export type LoadedConfigInternal = T.LoadConfigResult & {
  readonly warnings: readonly Diagnostic<unknown>[];
};

export async function readConfigFile(
  path: string,
  layer: S.ConfigLayer,
  cwd?: string
): Promise<ParsedConfigFile> {
  if (layer === 'local') await S.assertLocalInside(path, cwd || process.cwd());
  if ((await stat(path)).size > MAX_BYTES)
    throw d.SKILLS_CONFIG_PARSE_ERROR({
      path,
      detail: `config file exceeds maximum size of ${MAX_BYTES} bytes`,
    });
  const doc = S.parseYamlDoc(path, await readFile(path, 'utf-8'));
  let raw: unknown;
  try {
    raw = doc.toJS({ maxAliasCount: 50 });
  } catch (err) {
    throw d.SKILLS_CONFIG_PARSE_ERROR({
      path,
      detail: stripTerminalEscapes(err instanceof Error ? err.message : String(err)),
    });
  }
  return { path, ...S.validateRawConfig(raw, { path, layer }) };
}
export async function loadConfigLayers(
  options: InternalLoadConfigOptions = {}
): Promise<LoadedConfigInternal> {
  const env = options.processEnv ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const useEnv = options.env !== false;
  const warnings: Diagnostic<unknown>[] = [];
  const merged: T.SkillsConfig = {};
  const sources: { local?: string; global?: string; file?: string } = {};
  const origins: Record<string, T.ConfigValueSource> = Object.fromEntries(
    S.CONFIG_KEY_PATHS.map((k) => [k, 'default'])
  );
  const emit = (diag: Diagnostic<unknown>) => (
    warnings.push(diag),
    (options.onWarning ?? warn)(diag)
  );
  const apply = async (p: string, layer: S.ConfigLayer) => {
    const parsed = await readConfigFile(p, layer, layer === 'local' ? cwd : undefined);
    parsed.warnings.forEach(emit);
    const inc = parsed.config;
    for (const k of SCALARS)
      if (inc[k] !== undefined)
        (((merged as Record<string, unknown>)[k] = inc[k]), (origins[k] = layer));
    if (inc.audit !== undefined) {
      const m: T.AuditConfig = { ...S.normalizeAuditFields(merged.audit) };
      const n = S.normalizeAuditFields(inc.audit);
      if (n.enabled !== undefined)
        ((m.enabled = n.enabled), (origins['audit.enabled'] = origins.audit = layer));
      if (n.exclude !== undefined)
        ((m.exclude = [...n.exclude]), (origins['audit.exclude'] = origins.audit = layer));
      merged.audit = m.exclude === undefined && m.enabled !== undefined ? m.enabled : m;
    }
    if (inc.agents !== undefined) {
      const m: T.AgentsConfig = { ...merged.agents };
      for (const k of S.AGENTS_SUBKEYS)
        if (inc.agents[k] !== undefined)
          ((m[k] = [...inc.agents[k]!]), (origins[`agents.${k}`] = layer));
      merged.agents = m;
    }
    sources[layer] = parsed.path;
  };
  const explicit = options.path ?? (useEnv ? env.SKILLS_CONFIG?.trim() || undefined : undefined);
  if (!(useEnv && isTruthy(env.SKILLS_NO_CONFIG))) {
    if (explicit) {
      const p = resolve(cwd, explicit);
      if (!existsSync(p)) throw d.SKILLS_LOCAL_PATH_NOT_FOUND({ path: p });
      await apply(p, 'file');
    } else {
      for (const [layer, on, canonical] of [
        ['global', options.global !== false, getGlobalConfigPath(env)],
        ['local', options.local !== false, getLocalConfigPath(cwd)],
      ] as const) {
        const disc = on ? discoverConfigFile(canonical) : null;
        if (disc) {
          if (disc.warning) emit(disc.warning);
          await apply(disc.path, layer);
        }
      }
    }
  }
  if (useEnv) {
    if (isOptOut(env.DISABLE_TELEMETRY) || isOptOut(env.DO_NOT_TRACK))
      ((merged.telemetry = false), (origins.telemetry = 'env'));
    const ie = env.INSTALL_INTERNAL_SKILLS;
    if (ie === '1' || ie === 'true' || ie === '0' || ie === 'false')
      ((merged.includeInternal = ie === '1' || ie === 'true'), (origins.includeInternal = 'env'));
  }
  return Object.freeze({
    config: deepFreeze(merged),
    sources: Object.freeze(sources),
    origins: Object.freeze(origins),
    warnings: Object.freeze(warnings),
  });
}
export const getRawConfigValue = (config: T.SkillsConfig, key: string): unknown => {
  if (!(S.CONFIG_KEY_PATHS as readonly string[]).includes(key)) return undefined;
  if (key === 'gitignore') return config.gitignore === true ? 'auto' : config.gitignore;
  if (key === 'audit.enabled') return S.normalizeAuditFields(config.audit).enabled;
  if (key === 'audit.exclude') return S.normalizeAuditFields(config.audit).exclude;
  return key.startsWith('agents.')
    ? config.agents?.[key.slice(7) as keyof T.AgentsConfig]
    : (config as Record<string, unknown>)[key];
};
export const getEffectiveConfigValue = (config: T.SkillsConfig, key: string): unknown => {
  if (!(S.CONFIG_KEY_PATHS as readonly string[]).includes(key)) return undefined;
  if (key === 'audit') {
    const n = S.normalizeAuditFields(config.audit);
    return n.exclude?.length
      ? { enabled: n.enabled ?? true, exclude: [...n.exclude] }
      : (n.enabled ?? true);
  }
  return (
    getRawConfigValue(config, key) ??
    (key === 'audit.enabled'
      ? true
      : key === 'audit.exclude' || key.startsWith('agents.')
        ? []
        : (S.DEFAULT_CONFIG_VALUES as Record<string, unknown>)[key])
  );
};
