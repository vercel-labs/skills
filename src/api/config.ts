import { agents as agentConfigs } from '../agents/definitions.ts';
import { diagnostics as d } from '../diagnostics.ts';
import type { AgentType } from '../types.ts';
import type * as T from './types.ts';

type K<S extends string> = S extends `${infer A} ${infer B}` ? A | K<B> : S;
export type ResolvedConfig = Record<K<'lockfile fullDepth includeInternal telemetry'>, boolean> & {
  cwd: string;
  scope: T.Scope;
  mode: T.InstallMode;
  gitignore: T.GitignoreMode;
  audit: { enabled: boolean; exclude: readonly string[] };
  duplicates: 'first' | 'error';
  symlinks: 'follow' | 'reject';
  agents: T.AgentsConfig;
};
type Overrides = Omit<T.SkillsConfig, 'agents'>;
const badOpt = (option: string, expected: string) =>
  d.SKILLS_INVALID_OPTION_VALUE({ option, expected });
const ENUMS: ReadonlyArray<[keyof ResolvedConfig, readonly string[], string]> = [
  ['scope', ['project', 'global'], "'project' or 'global'"],
  ['mode', ['auto', 'symlink', 'copy'], "'auto', 'symlink' or 'copy'"],
  ['duplicates', ['first', 'error'], "'first' or 'error'"],
  ['symlinks', ['follow', 'reject'], "'follow' or 'reject'"],
];
const normAudit = (
  v: boolean | T.AuditConfig | undefined
): { enabled: boolean; exclude: readonly string[] } => {
  if (v === undefined || typeof v === 'boolean') return { enabled: v ?? true, exclude: [] };
  if (typeof v !== 'object' || v === null || Array.isArray(v))
    throw badOpt('audit', 'a boolean or { enabled?: boolean, exclude?: string[] }');
  if (v.enabled !== undefined && typeof v.enabled !== 'boolean')
    throw badOpt('audit.enabled', 'a boolean');
  if (
    v.exclude !== undefined &&
    (!Array.isArray(v.exclude) || v.exclude.some((i) => typeof i !== 'string' || !i.trim()))
  )
    throw badOpt('audit.exclude', 'an array of non-empty strings');
  return { enabled: v.enabled ?? true, exclude: v.exclude ?? [] };
};
export function resolveConfig(options: T.BaseOptions & Overrides = {}): ResolvedConfig {
  const cfg = options.config ?? {};
  const pick = <K0 extends keyof Overrides>(k: K0): Overrides[K0] => options[k] ?? cfg[k];
  const gi = pick('gitignore');
  if (gi !== undefined && gi !== true && gi !== false && gi !== 'auto' && gi !== 'always')
    throw badOpt('gitignore', "'auto', 'always', true, or false");
  const res: ResolvedConfig = {
    cwd: options.cwd ?? process.cwd(),
    scope: pick('scope') ?? 'project',
    mode: pick('mode') ?? 'auto',
    lockfile: pick('lockfile') ?? true,
    gitignore: gi === undefined || gi === true ? 'auto' : gi,
    audit: normAudit(pick('audit')),
    fullDepth: pick('fullDepth') ?? false,
    includeInternal: pick('includeInternal') ?? false,
    duplicates: pick('duplicates') ?? 'first',
    symlinks: pick('symlinks') ?? 'follow',
    telemetry: pick('telemetry') ?? true,
    agents: cfg.agents ?? {},
  };
  for (const [opt, valid, expected] of ENUMS)
    if (!valid.includes(res[opt] as string)) throw badOpt(opt, expected);
  assertKnownAgents(res.agents.include);
  assertKnownAgents(res.agents.exclude);
  assertKnownAgents(res.agents.default);
  return res;
}
export function assertKnownAgents(
  ids: readonly string[] | undefined
): asserts ids is readonly AgentType[] | undefined {
  const unknown = ids?.filter((id) => !Object.hasOwn(agentConfigs, id)) ?? [];
  if (unknown.length)
    throw d.SKILLS_INVALID_AGENTS({ invalid: unknown, valid: Object.keys(agentConfigs) });
}
export const isAgentAllowed = (agent: string, config: T.AgentsConfig): boolean =>
  (!config.include || config.include.includes(agent)) && !config.exclude?.includes(agent);
