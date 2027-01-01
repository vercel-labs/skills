import { agents as agentConfigs } from '../agents/definitions.ts';
import type { AgentType } from '../types.ts';
import { diagnostics } from '../diagnostics.ts';
import {
  DEFAULT_MAX_INDEX_BYTES,
  WELLKNOWN_MAX_INDEX_EXPECTED,
  parseWellKnownMaxIndexBytes,
} from '../sources/wellknown.ts';
import type {
  AgentsConfig,
  AuditConfig,
  WellKnownConfig,
  BaseOptions,
  GitConfig,
  GitignoreMode,
  InstallMode,
  Scope,
  SkillsConfig,
} from './types.ts';

/** Every setting with its default applied. */
export interface ResolvedConfig {
  cwd: string;
  scope: Scope;
  mode: InstallMode;
  lockfile: boolean;
  gitignore: GitignoreMode;
  audit: { enabled: boolean; exclude: readonly string[] };
  fullDepth: boolean;
  includeInternal: boolean;
  exclude: readonly string[];
  wellKnown: { maxIndexSize: number };
  duplicates: 'first' | 'error';
  symlinks: 'follow' | 'reject';
  git: GitConfig & { submodules: 'same-host' | 'all' };
  telemetry: boolean;
  agents: AgentsConfig;
}

type Overrides = Omit<SkillsConfig, 'agents'>;

function normalizeGitignoreOption(value: 'auto' | 'always' | boolean | undefined): GitignoreMode {
  if (value === undefined || value === true || value === 'auto') return 'auto';
  if (value === 'always') return 'always';
  if (value === false) return false;
  throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
    option: 'gitignore',
    expected: "'auto', 'always', true, or false",
  });
}

function normalizeAuditOption(value: boolean | AuditConfig | undefined): {
  enabled: boolean;
  exclude: readonly string[];
} {
  if (value === undefined || value === true) return { enabled: true, exclude: [] };
  if (value === false) return { enabled: false, exclude: [] };
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
      option: 'audit',
      expected: 'a boolean or { enabled?: boolean, exclude?: string[] }',
    });
  }
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') {
    throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
      option: 'audit.enabled',
      expected: 'a boolean',
    });
  }
  if (
    value.exclude !== undefined &&
    (!Array.isArray(value.exclude) ||
      value.exclude.some((item) => typeof item !== 'string' || item.trim() === ''))
  ) {
    throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
      option: 'audit.exclude',
      expected: 'an array of non-empty strings',
    });
  }
  return {
    enabled: value.enabled ?? true,
    exclude: value.exclude ?? [],
  };
}

function normalizeExcludeList(value: readonly string[] | undefined): readonly string[] {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.some((item) => typeof item !== 'string' || item.trim() === '')
  ) {
    throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
      option: 'exclude',
      expected: 'an array of non-empty strings',
    });
  }
  return value.map((item) => item.trim());
}

function validateGitOption(value: GitConfig | undefined): GitConfig | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
      option: 'git',
      expected: "an object { submodules?: 'same-host' | 'all' }",
    });
  }
  if (
    value.submodules !== undefined &&
    value.submodules !== 'same-host' &&
    value.submodules !== 'all'
  ) {
    throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
      option: 'git.submodules',
      expected: "'same-host' or 'all'",
    });
  }
  if (
    value.minimumAge !== undefined &&
    (!Number.isSafeInteger(value.minimumAge) || value.minimumAge < 0)
  ) {
    throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
      option: 'git.minimumAge',
      expected: 'a non-negative integer in minutes',
    });
  }
  if (value.verifiedOnly !== undefined && typeof value.verifiedOnly !== 'boolean') {
    throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
      option: 'git.verifiedOnly',
      expected: 'true or false',
    });
  }
  return value;
}

function normalizeGitOption(
  optionGit: GitConfig | undefined,
  configGit: GitConfig | undefined
): ResolvedConfig['git'] {
  const validConfig = validateGitOption(configGit);
  const validOption = validateGitOption(optionGit);
  return {
    minimumAge: validOption?.minimumAge ?? validConfig?.minimumAge,
    verifiedOnly: validOption?.verifiedOnly ?? validConfig?.verifiedOnly,
    submodules: validOption?.submodules ?? validConfig?.submodules ?? 'same-host',
  };
}

function assertPlainWellKnown(value: unknown): WellKnownConfig | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
      option: 'wellKnown',
      expected: 'an object ({ maxIndexSize?: string | number })',
    });
  }
  return value as WellKnownConfig;
}

function normalizeWellKnownOption(
  optionValue: WellKnownConfig | undefined,
  configValue: WellKnownConfig | undefined
): { maxIndexSize: number } {
  const fromOption = assertPlainWellKnown(optionValue);
  const fromConfig = assertPlainWellKnown(configValue);
  const rawMax =
    fromOption?.maxIndexSize !== undefined ? fromOption.maxIndexSize : fromConfig?.maxIndexSize;
  if (rawMax === undefined) {
    return { maxIndexSize: DEFAULT_MAX_INDEX_BYTES };
  }
  const bytes = parseWellKnownMaxIndexBytes(rawMax);
  if (bytes === null) {
    throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
      option: 'wellKnown.maxIndexSize',
      expected: WELLKNOWN_MAX_INDEX_EXPECTED,
    });
  }
  return { maxIndexSize: bytes };
}

/** Merge per-call options > `options.config` > defaults (`exclude` unions both). Never reads config files on disk. */
export function resolveConfig(options: BaseOptions & Overrides = {}): ResolvedConfig {
  const config = options.config ?? {};
  const pick = <K extends keyof Overrides>(key: K): Overrides[K] =>
    options[key] !== undefined ? options[key] : config[key];

  const configExclude = normalizeExcludeList(config.exclude);
  const optionExclude = normalizeExcludeList(options.exclude);

  const resolved: ResolvedConfig = {
    cwd: options.cwd ?? process.cwd(),
    scope: pick('scope') ?? 'project',
    mode: pick('mode') ?? 'auto',
    lockfile: pick('lockfile') ?? true,
    gitignore: normalizeGitignoreOption(pick('gitignore')),
    audit: normalizeAuditOption(pick('audit')),
    fullDepth: pick('fullDepth') ?? false,
    includeInternal: pick('includeInternal') ?? false,
    exclude: [...new Set([...configExclude, ...optionExclude])],
    wellKnown: normalizeWellKnownOption(options.wellKnown, config.wellKnown),
    duplicates: pick('duplicates') ?? 'first',
    symlinks: pick('symlinks') ?? 'follow',
    git: normalizeGitOption(options.git, config.git),
    telemetry: pick('telemetry') ?? true,
    agents: config.agents ?? {},
  };

  if (resolved.scope !== 'project' && resolved.scope !== 'global') {
    throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
      option: 'scope',
      expected: "'project' or 'global'",
    });
  }
  if (!['auto', 'symlink', 'copy'].includes(resolved.mode)) {
    throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
      option: 'mode',
      expected: "'auto', 'symlink' or 'copy'",
    });
  }
  if (resolved.duplicates !== 'first' && resolved.duplicates !== 'error') {
    throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
      option: 'duplicates',
      expected: "'first' or 'error'",
    });
  }
  if (resolved.symlinks !== 'follow' && resolved.symlinks !== 'reject') {
    throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
      option: 'symlinks',
      expected: "'follow' or 'reject'",
    });
  }
  assertKnownAgents(resolved.agents.include);
  assertKnownAgents(resolved.agents.exclude);
  assertKnownAgents(resolved.agents.default);
  return resolved;
}

function isKnownAgent(id: string): id is AgentType {
  return Object.hasOwn(agentConfigs, id);
}

/** Throw `SKILLS_INVALID_AGENTS` for any unsupported agent id. */
export function assertKnownAgents(
  ids: readonly string[] | undefined
): asserts ids is readonly AgentType[] | undefined {
  const unknown = ids?.filter((id) => !isKnownAgent(id)) ?? [];
  if (unknown.length > 0) {
    throw diagnostics.SKILLS_INVALID_AGENTS({ invalid: unknown, valid: Object.keys(agentConfigs) });
  }
}

export function isAgentAllowed(agent: string, config: AgentsConfig): boolean {
  if (config.include && !config.include.includes(agent)) return false;
  return !config.exclude?.includes(agent);
}
