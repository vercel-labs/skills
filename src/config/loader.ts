import { readFile, realpath, stat } from 'fs/promises';
import { existsSync } from 'fs';
import { relative, resolve, sep } from 'path';
import type { Diagnostic } from 'nostics';
import type {
  AgentsConfig,
  AuditConfig,
  ConfigValueSource,
  GitConfig,
  LoadConfigOptions,
  LoadConfigResult,
  SkillsConfig,
  WellKnownConfig,
} from '../api/types.ts';
import { diagnostics, warn } from '../diagnostics.ts';
import { stripTerminalEscapes } from '../skills/sanitize.ts';
import { discoverConfigFile, getGlobalConfigPath, getLocalConfigPath } from './paths.ts';
import {
  DEFAULT_CONFIG_VALUES,
  normalizeAuditFields,
  validateRawConfig,
  type ConfigLayer,
} from './schema.ts';

const MAX_CONFIG_BYTES = 256 * 1024;
const MAX_YAML_ALIASES = 50;

function isPathInsideDir(targetPath: string, baseDir: string): boolean {
  const rel = relative(baseDir, targetPath);
  return rel === '' || (!rel.startsWith('..') && !rel.includes(`${sep}..${sep}`) && rel !== '..');
}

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

export interface ParsedConfigFile {
  path: string;
  config: SkillsConfig;
  warnings: Diagnostic<unknown>[];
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
    const baseDir = await realpath(cwd || process.cwd()).catch(() => resolve(cwd || process.cwd()));
    const resolvedTarget = await realpath(filePath).catch(() => null);
    if (!resolvedTarget || !isPathInsideDir(resolvedTarget, baseDir)) {
      throw diagnostics.SKILLS_CONFIG_PARSE_ERROR({
        path: filePath,
        detail: 'local config symlink points outside the project directory',
      });
    }
  }

  const info = await stat(filePath);
  if (info.size > MAX_CONFIG_BYTES) {
    throw diagnostics.SKILLS_CONFIG_PARSE_ERROR({
      path: filePath,
      detail: `config file exceeds maximum size of ${MAX_CONFIG_BYTES} bytes`,
    });
  }

  const content = await readFile(filePath, 'utf-8');
  const { parseDocument } = await import('yaml');
  const doc = parseDocument(content, { prettyErrors: false });

  if (doc.errors.length > 0) {
    const first = doc.errors[0]!;
    const pos = first.linePos?.[0];
    throw diagnostics.SKILLS_CONFIG_PARSE_ERROR({
      path: filePath,
      line: pos?.line,
      col: pos?.col,
      detail: stripTerminalEscapes(first.message).replace(/\s+/g, ' ').trim(),
    });
  }

  let raw: unknown;
  try {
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

function freezeAudit(audit: boolean | AuditConfig): boolean | AuditConfig {
  if (typeof audit === 'boolean') return audit;
  return Object.freeze({
    ...(audit.enabled !== undefined && { enabled: audit.enabled }),
    ...(audit.exclude !== undefined && { exclude: Object.freeze([...audit.exclude]) }),
  });
}

function freezeGit(git: GitConfig): GitConfig {
  return Object.freeze({
    ...(git.submodules !== undefined && { submodules: git.submodules }),
  });
}

function freezeAgents(agents: AgentsConfig): AgentsConfig {
  return Object.freeze({
    ...(agents.include !== undefined && { include: Object.freeze([...agents.include]) }),
    ...(agents.exclude !== undefined && { exclude: Object.freeze([...agents.exclude]) }),
    ...(agents.default !== undefined && { default: Object.freeze([...agents.default]) }),
  });
}

function freezeWellKnown(wellKnown: WellKnownConfig): WellKnownConfig {
  return Object.freeze({
    ...(wellKnown.maxIndexSize !== undefined && { maxIndexSize: wellKnown.maxIndexSize }),
  });
}

function mergeLayerInto(
  target: SkillsConfig,
  origins: Record<string, ConfigValueSource>,
  incoming: SkillsConfig,
  source: Exclude<ConfigValueSource, 'default'>
): void {
  const scalarKeys = [
    'scope',
    'telemetry',
    'mode',
    'lockfile',
    'gitignore',
    'fullDepth',
    'includeInternal',
    'duplicates',
    'symlinks',
  ] as const;

  for (const key of scalarKeys) {
    if (incoming[key] !== undefined) {
      (target as Record<string, unknown>)[key] = incoming[key];
      origins[key] = source;
    }
  }

  if (incoming.exclude !== undefined) {
    target.exclude = [...incoming.exclude];
    origins.exclude = source;
  }

  if (incoming.audit !== undefined) {
    const prev = normalizeAuditFields(target.audit);
    const next = normalizeAuditFields(incoming.audit);
    const merged: AuditConfig = { ...prev };
    if (next.enabled !== undefined) {
      merged.enabled = next.enabled;
      origins['audit.enabled'] = source;
      origins.audit = source;
    }
    if (next.exclude !== undefined) {
      merged.exclude = [...next.exclude];
      origins['audit.exclude'] = source;
      origins.audit = source;
    }
    // Preserve boolean shorthand when only `enabled` is set and no `exclude` exists
    target.audit =
      merged.exclude === undefined && merged.enabled !== undefined ? merged.enabled : merged;
  }

  if (incoming.git !== undefined) {
    const merged: GitConfig = { ...(target.git ?? {}) };
    if (incoming.git.submodules !== undefined) {
      merged.submodules = incoming.git.submodules;
      origins['git.submodules'] = source;
    }
    target.git = merged;
  }

  if (incoming.agents !== undefined) {
    const merged: AgentsConfig = { ...(target.agents ?? {}) };
    if (incoming.agents.include !== undefined) {
      merged.include = [...incoming.agents.include];
      origins['agents.include'] = source;
    }
    if (incoming.agents.exclude !== undefined) {
      merged.exclude = [...incoming.agents.exclude];
      origins['agents.exclude'] = source;
    }
    if (incoming.agents.default !== undefined) {
      merged.default = [...incoming.agents.default];
      origins['agents.default'] = source;
    }
    target.agents = merged;
  }

  if (incoming.wellKnown !== undefined) {
    const merged: WellKnownConfig = { ...(target.wellKnown ?? {}) };
    if (incoming.wellKnown.maxIndexSize !== undefined) {
      merged.maxIndexSize = incoming.wellKnown.maxIndexSize;
      origins['wellKnown.maxIndexSize'] = source;
    }
    target.wellKnown = merged;
  }
}

function applyCuratedEnvOverrides(
  target: SkillsConfig,
  origins: Record<string, ConfigValueSource>,
  env: NodeJS.ProcessEnv
): void {
  if (isOptOutEnv(env.DISABLE_TELEMETRY) || isOptOutEnv(env.DO_NOT_TRACK)) {
    target.telemetry = false;
    origins.telemetry = 'env';
  }
  const internalEnv = env.INSTALL_INTERNAL_SKILLS;
  if (internalEnv !== undefined && internalEnv.trim() !== '') {
    if (internalEnv === '1' || internalEnv === 'true') {
      target.includeInternal = true;
      origins.includeInternal = 'env';
    } else if (internalEnv === '0' || internalEnv === 'false') {
      target.includeInternal = false;
      origins.includeInternal = 'env';
    }
  }
}

export interface InternalLoadConfigOptions extends LoadConfigOptions {
  /** Skip all YAML config files while retaining curated environment overrides. */
  disableFiles?: boolean;
  /** Process environment override (primarily for tests). @default process.env */
  processEnv?: NodeJS.ProcessEnv;
}

export interface LoadedConfigInternal extends LoadConfigResult {
  readonly warnings: readonly Diagnostic<unknown>[];
}

/**
 * Load, validate, and merge config layers (`global` -> `local` -> curated `env`).
 * Reports non-fatal diagnostics via `warn()` (which routes to `onWarning` inside
 * `withWarnings()` or prints in the CLI) and also returns them in `warnings`.
 */
export async function loadConfigLayers(
  options: InternalLoadConfigOptions = {}
): Promise<LoadedConfigInternal> {
  const env = options.processEnv ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const useEnv = options.env !== false;
  const warnings: Diagnostic<unknown>[] = [];
  const emitWarning = (diagnostic: Diagnostic<unknown>) => {
    warnings.push(diagnostic);
    if (options.onWarning) options.onWarning(diagnostic);
    else warn(diagnostic);
  };

  const merged: SkillsConfig = {};
  const origins: Record<string, ConfigValueSource> = {
    scope: 'default',
    telemetry: 'default',
    mode: 'default',
    lockfile: 'default',
    gitignore: 'default',
    audit: 'default',
    'audit.enabled': 'default',
    'audit.exclude': 'default',
    fullDepth: 'default',
    includeInternal: 'default',
    exclude: 'default',
    duplicates: 'default',
    symlinks: 'default',
    'git.submodules': 'default',
    'agents.include': 'default',
    'agents.exclude': 'default',
    'agents.default': 'default',
    'wellKnown.maxIndexSize': 'default',
  };
  const sources: { local?: string; global?: string; file?: string } = {};

  const disableFiles = options.disableFiles || (useEnv && isTruthyEnv(env.SKILLS_NO_CONFIG));
  const explicitPath =
    options.path ?? (useEnv && env.SKILLS_CONFIG?.trim() ? env.SKILLS_CONFIG.trim() : undefined);

  if (!disableFiles) {
    if (explicitPath) {
      const resolvedPath = resolve(cwd, explicitPath);
      if (!existsSync(resolvedPath)) {
        throw diagnostics.SKILLS_LOCAL_PATH_NOT_FOUND({ path: resolvedPath });
      }
      const parsed = await readConfigFile(resolvedPath, 'file');
      for (const warning of parsed.warnings) emitWarning(warning);
      mergeLayerInto(merged, origins, parsed.config, 'file');
      sources.file = parsed.path;
    } else {
      if (options.global !== false) {
        const discovered = discoverConfigFile(getGlobalConfigPath(env));
        if (discovered) {
          if (discovered.warning) emitWarning(discovered.warning);
          const parsed = await readConfigFile(discovered.path, 'global');
          for (const warning of parsed.warnings) emitWarning(warning);
          mergeLayerInto(merged, origins, parsed.config, 'global');
          sources.global = parsed.path;
        }
      }
      if (options.local !== false) {
        const discovered = discoverConfigFile(getLocalConfigPath(cwd));
        if (discovered) {
          if (discovered.warning) emitWarning(discovered.warning);
          const parsed = await readConfigFile(discovered.path, 'local', cwd);
          for (const warning of parsed.warnings) emitWarning(warning);
          mergeLayerInto(merged, origins, parsed.config, 'local');
          sources.local = parsed.path;
        }
      }
    }
  }

  if (useEnv) {
    applyCuratedEnvOverrides(merged, origins, env);
  }

  const frozenConfig: SkillsConfig = Object.freeze({
    ...(merged.scope !== undefined && { scope: merged.scope }),
    ...(merged.telemetry !== undefined && { telemetry: merged.telemetry }),
    ...(merged.mode !== undefined && { mode: merged.mode }),
    ...(merged.lockfile !== undefined && { lockfile: merged.lockfile }),
    ...(merged.gitignore !== undefined && { gitignore: merged.gitignore }),
    ...(merged.audit !== undefined && { audit: freezeAudit(merged.audit) }),
    ...(merged.fullDepth !== undefined && { fullDepth: merged.fullDepth }),
    ...(merged.includeInternal !== undefined && { includeInternal: merged.includeInternal }),
    ...(merged.exclude !== undefined && { exclude: Object.freeze([...merged.exclude]) }),
    ...(merged.duplicates !== undefined && { duplicates: merged.duplicates }),
    ...(merged.symlinks !== undefined && { symlinks: merged.symlinks }),
    ...(merged.git !== undefined && { git: freezeGit(merged.git) }),
    ...(merged.agents !== undefined && { agents: freezeAgents(merged.agents) }),
    ...(merged.wellKnown !== undefined && { wellKnown: freezeWellKnown(merged.wellKnown) }),
  });

  return Object.freeze({
    config: frozenConfig,
    sources: Object.freeze(sources),
    origins: Object.freeze(origins),
    warnings: Object.freeze(warnings),
  });
}

/** Return effective value for a dot-path key with built-in defaults applied. */
export function getEffectiveConfigValue(config: SkillsConfig, key: string): unknown {
  switch (key) {
    case 'scope':
      return config.scope ?? DEFAULT_CONFIG_VALUES.scope;
    case 'telemetry':
      return config.telemetry ?? DEFAULT_CONFIG_VALUES.telemetry;
    case 'mode':
      return config.mode ?? DEFAULT_CONFIG_VALUES.mode;
    case 'lockfile':
      return config.lockfile ?? DEFAULT_CONFIG_VALUES.lockfile;
    case 'gitignore':
      return config.gitignore === true
        ? 'auto'
        : (config.gitignore ?? DEFAULT_CONFIG_VALUES.gitignore);
    case 'audit': {
      const normalized = normalizeAuditFields(config.audit);
      if (normalized.exclude && normalized.exclude.length > 0) {
        return { enabled: normalized.enabled ?? true, exclude: [...normalized.exclude] };
      }
      return normalized.enabled ?? true;
    }
    case 'audit.enabled':
      return normalizeAuditFields(config.audit).enabled ?? DEFAULT_CONFIG_VALUES.audit.enabled;
    case 'audit.exclude':
      return normalizeAuditFields(config.audit).exclude ?? [];
    case 'fullDepth':
      return config.fullDepth ?? DEFAULT_CONFIG_VALUES.fullDepth;
    case 'includeInternal':
      return config.includeInternal ?? DEFAULT_CONFIG_VALUES.includeInternal;
    case 'exclude':
      return config.exclude ?? DEFAULT_CONFIG_VALUES.exclude;
    case 'duplicates':
      return config.duplicates ?? DEFAULT_CONFIG_VALUES.duplicates;
    case 'symlinks':
      return config.symlinks ?? DEFAULT_CONFIG_VALUES.symlinks;
    case 'git.submodules':
      return config.git?.submodules ?? DEFAULT_CONFIG_VALUES.git.submodules;
    case 'agents.include':
      return config.agents?.include ?? [];
    case 'agents.exclude':
      return config.agents?.exclude ?? [];
    case 'agents.default':
      return config.agents?.default ?? [];
    case 'wellKnown.maxIndexSize':
      return config.wellKnown?.maxIndexSize ?? DEFAULT_CONFIG_VALUES.wellKnown.maxIndexSize;
    default:
      return undefined;
  }
}

/** Return raw (unset -> undefined) value for a dot-path key within a single layer. */
export function getRawConfigValue(config: SkillsConfig, key: string): unknown {
  switch (key) {
    case 'scope':
      return config.scope;
    case 'telemetry':
      return config.telemetry;
    case 'mode':
      return config.mode;
    case 'lockfile':
      return config.lockfile;
    case 'gitignore':
      return config.gitignore === true ? 'auto' : config.gitignore;
    case 'audit':
      return config.audit;
    case 'audit.enabled':
      return normalizeAuditFields(config.audit).enabled;
    case 'audit.exclude':
      return normalizeAuditFields(config.audit).exclude;
    case 'fullDepth':
      return config.fullDepth;
    case 'includeInternal':
      return config.includeInternal;
    case 'exclude':
      return config.exclude;
    case 'duplicates':
      return config.duplicates;
    case 'symlinks':
      return config.symlinks;
    case 'git.submodules':
      return config.git?.submodules;
    case 'agents.include':
      return config.agents?.include;
    case 'agents.exclude':
      return config.agents?.exclude;
    case 'agents.default':
      return config.agents?.default;
    case 'wellKnown.maxIndexSize':
      return config.wellKnown?.maxIndexSize;
    default:
      return undefined;
  }
}
