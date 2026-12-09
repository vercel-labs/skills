import { existsSync } from 'fs';
import { readFile, stat } from 'fs/promises';
import { resolve } from 'path';
import type { Diagnostic } from 'nostics';
import type {
  AgentsConfig,
  AuditConfig,
  ConfigValueSource,
  LoadConfigOptions,
  LoadConfigResult,
  SkillsConfig,
} from '../api/types.ts';
import { diagnostics, warn } from '../diagnostics.ts';
import { stripTerminalEscapes } from '../skills/sanitize.ts';
import { discoverConfigFile, getGlobalConfigPath, getLocalConfigPath } from './paths.ts';
import {
  AGENTS_SUBKEYS,
  CONFIG_KEY_PATHS,
  DEFAULT_CONFIG_VALUES,
  TOP_LEVEL_CONFIG_KEYS,
  assertLocalConfigInsideDir,
  normalizeAuditFields,
  validateRawConfig,
  type ConfigLayer,
} from './schema.ts';

const MAX_CONFIG_BYTES = 256 * 1024;
const MAX_YAML_ALIASES = 50;

const SCALAR_CONFIG_KEYS = TOP_LEVEL_CONFIG_KEYS.filter(
  (key) => key !== 'audit' && key !== 'agents'
) as ReadonlyArray<Exclude<(typeof TOP_LEVEL_CONFIG_KEYS)[number], 'audit' | 'agents'>>;

function isTruthyEnv(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === '1' || normalized === 'true';
}

function isOptOutEnv(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized !== '0' && normalized !== 'false';
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) {
      deepFreeze(child);
    }
    Object.freeze(value);
  }
  return value;
}

export interface ParsedConfigFile {
  path: string;
  config: SkillsConfig;
  warnings: Diagnostic<unknown>[];
}

export interface InternalLoadConfigOptions extends LoadConfigOptions {
  processEnv?: NodeJS.ProcessEnv;
}

export interface LoadedConfigInternal extends LoadConfigResult {
  readonly warnings: readonly Diagnostic<unknown>[];
}

/**
 * Read, parse, and validate one YAML config file.
 * Throws `SKILLS_CONFIG_PARSE_ERROR` on syntax errors, non-mapping roots,
 * oversized files, YAML alias bombs, or local symlinks escaping `cwd`.
 */
export async function readConfigFile(
  filePath: string,
  layer: ConfigLayer,
  cwd?: string
): Promise<ParsedConfigFile> {
  if (layer === 'local') {
    await assertLocalConfigInsideDir(filePath, cwd || process.cwd());
  }

  const info = await stat(filePath);
  if (info.size > MAX_CONFIG_BYTES) {
    throw diagnostics.SKILLS_CONFIG_PARSE_ERROR({
      path: filePath,
      detail: `config file exceeds maximum size of ${MAX_CONFIG_BYTES} bytes`,
    });
  }

  const content = await readFile(filePath, 'utf-8');
  // Lazily load `yaml` so CLI invocations without a config file skip its parse/startup cost.
  const { parseDocument } = await import('yaml');
  const doc = parseDocument(content, { prettyErrors: false });

  if (doc.errors.length > 0) {
    const firstError = doc.errors[0]!;
    const pos = firstError.linePos?.[0];
    throw diagnostics.SKILLS_CONFIG_PARSE_ERROR({
      path: filePath,
      line: pos?.line,
      col: pos?.col,
      detail: stripTerminalEscapes(firstError.message).replace(/\s+/g, ' ').trim(),
    });
  }

  let raw: unknown;
  try {
    // Cap alias expansion to defend against YAML billion-laughs alias bombs.
    raw = doc.toJS({ maxAliasCount: MAX_YAML_ALIASES });
  } catch (error) {
    throw diagnostics.SKILLS_CONFIG_PARSE_ERROR({
      path: filePath,
      detail: stripTerminalEscapes(error instanceof Error ? error.message : String(error)),
    });
  }

  const { config, warnings } = validateRawConfig(raw, { path: filePath, layer });
  return { path: filePath, config, warnings };
}

export async function loadConfigLayers(
  options: InternalLoadConfigOptions = {}
): Promise<LoadedConfigInternal> {
  const env = options.processEnv ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const useEnv = options.env !== false;
  const warnings: Diagnostic<unknown>[] = [];
  const merged: SkillsConfig = {};
  const sources: { local?: string; global?: string; file?: string } = {};
  const origins: Record<string, ConfigValueSource> = Object.fromEntries(
    CONFIG_KEY_PATHS.map((key) => [key, 'default'])
  );

  const emitWarning = (diagnostic: Diagnostic<unknown>) => {
    warnings.push(diagnostic);
    (options.onWarning ?? warn)(diagnostic);
  };

  const applyLayer = async (filePath: string, layer: ConfigLayer) => {
    const parsed = await readConfigFile(filePath, layer, layer === 'local' ? cwd : undefined);
    for (const warning of parsed.warnings) {
      emitWarning(warning);
    }

    const incoming = parsed.config;
    for (const key of SCALAR_CONFIG_KEYS) {
      if (incoming[key] !== undefined) {
        (merged as Record<string, unknown>)[key] = incoming[key];
        origins[key] = layer;
      }
    }

    if (incoming.audit !== undefined) {
      const mergedAudit: AuditConfig = { ...normalizeAuditFields(merged.audit) };
      const incomingAudit = normalizeAuditFields(incoming.audit);
      if (incomingAudit.enabled !== undefined) {
        mergedAudit.enabled = incomingAudit.enabled;
        origins['audit.enabled'] = layer;
        origins.audit = layer;
      }
      if (incomingAudit.exclude !== undefined) {
        mergedAudit.exclude = [...incomingAudit.exclude];
        origins['audit.exclude'] = layer;
        origins.audit = layer;
      }
      merged.audit =
        mergedAudit.exclude === undefined && mergedAudit.enabled !== undefined
          ? mergedAudit.enabled
          : mergedAudit;
    }

    if (incoming.agents !== undefined) {
      const mergedAgents: AgentsConfig = { ...merged.agents };
      for (const subkey of AGENTS_SUBKEYS) {
        if (incoming.agents[subkey] !== undefined) {
          mergedAgents[subkey] = [...incoming.agents[subkey]!];
          origins[`agents.${subkey}`] = layer;
        }
      }
      merged.agents = mergedAgents;
    }

    sources[layer] = parsed.path;
  };

  const explicitPath =
    options.path ?? (useEnv ? env.SKILLS_CONFIG?.trim() || undefined : undefined);

  if (!(useEnv && isTruthyEnv(env.SKILLS_NO_CONFIG))) {
    if (explicitPath) {
      const resolvedPath = resolve(cwd, explicitPath);
      if (!existsSync(resolvedPath)) {
        throw diagnostics.SKILLS_LOCAL_PATH_NOT_FOUND({ path: resolvedPath });
      }
      await applyLayer(resolvedPath, 'file');
    } else {
      const layers = [
        ['global', options.global !== false, getGlobalConfigPath(env)],
        ['local', options.local !== false, getLocalConfigPath(cwd)],
      ] as const;

      for (const [layer, enabled, canonicalPath] of layers) {
        const discovered = enabled ? discoverConfigFile(canonicalPath) : null;
        if (!discovered) continue;
        if (discovered.warning) emitWarning(discovered.warning);
        await applyLayer(discovered.path, layer);
      }
    }
  }

  if (useEnv) {
    if (isOptOutEnv(env.DISABLE_TELEMETRY) || isOptOutEnv(env.DO_NOT_TRACK)) {
      merged.telemetry = false;
      origins.telemetry = 'env';
    }
    const internalEnv = env.INSTALL_INTERNAL_SKILLS;
    if (
      internalEnv === '1' ||
      internalEnv === 'true' ||
      internalEnv === '0' ||
      internalEnv === 'false'
    ) {
      merged.includeInternal = internalEnv === '1' || internalEnv === 'true';
      origins.includeInternal = 'env';
    }
  }

  return Object.freeze({
    config: deepFreeze(merged),
    sources: Object.freeze(sources),
    origins: Object.freeze(origins),
    warnings: Object.freeze(warnings),
  });
}

export function getRawConfigValue(config: SkillsConfig, key: string): unknown {
  if (!(CONFIG_KEY_PATHS as readonly string[]).includes(key)) return undefined;
  if (key === 'gitignore') return config.gitignore === true ? 'auto' : config.gitignore;
  if (key === 'audit.enabled') return normalizeAuditFields(config.audit).enabled;
  if (key === 'audit.exclude') return normalizeAuditFields(config.audit).exclude;
  if (key.startsWith('agents.')) {
    return config.agents?.[key.slice('agents.'.length) as keyof AgentsConfig];
  }
  return (config as Record<string, unknown>)[key];
}

export function getEffectiveConfigValue(config: SkillsConfig, key: string): unknown {
  if (!(CONFIG_KEY_PATHS as readonly string[]).includes(key)) return undefined;
  if (key === 'audit') {
    const normalized = normalizeAuditFields(config.audit);
    return normalized.exclude?.length
      ? { enabled: normalized.enabled ?? true, exclude: [...normalized.exclude] }
      : (normalized.enabled ?? true);
  }
  const rawValue = getRawConfigValue(config, key);
  if (rawValue !== undefined) return rawValue;
  if (key === 'audit.enabled') return true;
  if (key === 'audit.exclude' || key.startsWith('agents.')) return [];
  return (DEFAULT_CONFIG_VALUES as Record<string, unknown>)[key];
}
