import { agents as agentConfigs } from '../agents/definitions.ts';
import { diagnostics } from '../diagnostics.ts';
import type { AgentType } from '../types.ts';
import type {
  AgentsConfig,
  AuditConfig,
  BaseOptions,
  GitignoreMode,
  InstallMode,
  Scope,
  SkillsConfig,
} from './types.ts';

export interface ResolvedConfig {
  cwd: string;
  scope: Scope;
  mode: InstallMode;
  lockfile: boolean;
  gitignore: GitignoreMode;
  audit: { enabled: boolean; exclude: readonly string[] };
  fullDepth: boolean;
  includeInternal: boolean;
  duplicates: 'first' | 'error';
  symlinks: 'follow' | 'reject';
  telemetry: boolean;
  agents: AgentsConfig;
}

type ConfigOverrides = Omit<SkillsConfig, 'agents'>;

function invalidOptionError(option: string, expected: string) {
  return diagnostics.SKILLS_INVALID_OPTION_VALUE({ option, expected });
}

const ENUM_VALIDATIONS: ReadonlyArray<[keyof ResolvedConfig, readonly string[], string]> = [
  ['scope', ['project', 'global'], "'project' or 'global'"],
  ['mode', ['auto', 'symlink', 'copy'], "'auto', 'symlink' or 'copy'"],
  ['duplicates', ['first', 'error'], "'first' or 'error'"],
  ['symlinks', ['follow', 'reject'], "'follow' or 'reject'"],
];

function normalizeAuditConfig(value: boolean | AuditConfig | undefined): {
  enabled: boolean;
  exclude: readonly string[];
} {
  if (value === undefined || typeof value === 'boolean') {
    return { enabled: value ?? true, exclude: [] };
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalidOptionError('audit', 'a boolean or { enabled?: boolean, exclude?: string[] }');
  }
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') {
    throw invalidOptionError('audit.enabled', 'a boolean');
  }
  if (
    value.exclude !== undefined &&
    (!Array.isArray(value.exclude) ||
      value.exclude.some((entry) => typeof entry !== 'string' || !entry.trim()))
  ) {
    throw invalidOptionError('audit.exclude', 'an array of non-empty strings');
  }
  return { enabled: value.enabled ?? true, exclude: value.exclude ?? [] };
}

export function resolveConfig(options: BaseOptions & ConfigOverrides = {}): ResolvedConfig {
  const config = options.config ?? {};
  const pick = <Key extends keyof ConfigOverrides>(key: Key): ConfigOverrides[Key] =>
    options[key] ?? config[key];

  const gitignore = pick('gitignore');
  if (
    gitignore !== undefined &&
    gitignore !== true &&
    gitignore !== false &&
    gitignore !== 'auto' &&
    gitignore !== 'always'
  ) {
    throw invalidOptionError('gitignore', "'auto', 'always', true, or false");
  }

  const resolved: ResolvedConfig = {
    cwd: options.cwd ?? process.cwd(),
    scope: pick('scope') ?? 'project',
    mode: pick('mode') ?? 'auto',
    lockfile: pick('lockfile') ?? true,
    gitignore: gitignore === undefined || gitignore === true ? 'auto' : gitignore,
    audit: normalizeAuditConfig(pick('audit')),
    fullDepth: pick('fullDepth') ?? false,
    includeInternal: pick('includeInternal') ?? false,
    duplicates: pick('duplicates') ?? 'first',
    symlinks: pick('symlinks') ?? 'follow',
    telemetry: pick('telemetry') ?? true,
    agents: config.agents ?? {},
  };

  for (const [option, validValues, expected] of ENUM_VALIDATIONS) {
    if (!validValues.includes(resolved[option] as string)) {
      throw invalidOptionError(option, expected);
    }
  }

  assertKnownAgents(resolved.agents.include);
  assertKnownAgents(resolved.agents.exclude);
  assertKnownAgents(resolved.agents.default);
  return resolved;
}

export function assertKnownAgents(
  ids: readonly string[] | undefined
): asserts ids is readonly AgentType[] | undefined {
  const unknown = ids?.filter((id) => !Object.hasOwn(agentConfigs, id)) ?? [];
  if (unknown.length > 0) {
    throw diagnostics.SKILLS_INVALID_AGENTS({
      invalid: unknown,
      valid: Object.keys(agentConfigs),
    });
  }
}

export function isAgentAllowed(agent: string, config: AgentsConfig): boolean {
  return (!config.include || config.include.includes(agent)) && !config.exclude?.includes(agent);
}
