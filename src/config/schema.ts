import type { Diagnostic } from 'nostics';
import { agents as agentConfigs } from '../agents/definitions.ts';
import type {
  AgentsConfig,
  AuditConfig,
  GitConfig,
  GitignoreMode,
  InstallMode,
  Scope,
  SkillsConfig,
  WellKnownConfig,
} from '../api/types.ts';
import { diagnostics } from '../diagnostics.ts';
import { sanitizeMetadata } from '../skills/sanitize.ts';
import { WELLKNOWN_MAX_INDEX_EXPECTED, parseWellKnownMaxIndexBytes } from '../sources/wellknown.ts';

export type ConfigLayer = 'local' | 'global' | 'file';

export const GLOBAL_ONLY_KEYS = new Set<string>(['scope', 'telemetry', 'audit', 'git']);

/** A positive minimum age requires verification unless explicitly disabled. */
export function requiresVerifiedCommit(git?: GitConfig): boolean {
  return git?.verifiedOnly ?? (git?.minimumAge ?? 0) > 0;
}

export function isGlobalOnlyKeyPath(key: string): boolean {
  const topLevel = key.split('.')[0]!;
  return GLOBAL_ONLY_KEYS.has(topLevel);
}

export const TOP_LEVEL_CONFIG_KEYS = [
  'scope',
  'telemetry',
  'mode',
  'lockfile',
  'gitignore',
  'audit',
  'fullDepth',
  'includeInternal',
  'exclude',
  'duplicates',
  'symlinks',
  'git',
  'agents',
  'wellKnown',
] as const;

export const AUDIT_SUBKEYS = ['enabled', 'exclude'] as const;
export const GIT_SUBKEYS = ['submodules', 'minimumAge', 'verifiedOnly'] as const;
export const AGENTS_SUBKEYS = ['include', 'exclude', 'default'] as const;
export const WELL_KNOWN_SUBKEYS = ['maxIndexSize'] as const;

export const CONFIG_KEY_PATHS = [
  'scope',
  'telemetry',
  'mode',
  'lockfile',
  'gitignore',
  'audit',
  'audit.enabled',
  'audit.exclude',
  'fullDepth',
  'includeInternal',
  'exclude',
  'duplicates',
  'symlinks',
  'git.submodules',
  'git.minimumAge',
  'git.verifiedOnly',
  'agents.include',
  'agents.exclude',
  'agents.default',
  'wellKnown.maxIndexSize',
] as const;

export type ConfigKeyPath = (typeof CONFIG_KEY_PATHS)[number];

export interface NormalizedAuditConfig {
  enabled: boolean;
  exclude: readonly string[];
}

export const DEFAULT_CONFIG_VALUES: Readonly<{
  scope: Scope;
  telemetry: boolean;
  mode: InstallMode;
  lockfile: boolean;
  gitignore: GitignoreMode;
  audit: { enabled: boolean; exclude: readonly string[] };
  fullDepth: boolean;
  includeInternal: boolean;
  exclude: readonly string[];
  duplicates: 'first' | 'error';
  symlinks: 'follow' | 'reject';
  git: { submodules: 'same-host' | 'all' };
  agents: AgentsConfig;
  wellKnown: Readonly<{ maxIndexSize: string }>;
}> = Object.freeze({
  scope: 'project',
  telemetry: true,
  mode: 'auto',
  lockfile: true,
  gitignore: 'auto',
  audit: Object.freeze({ enabled: true, exclude: Object.freeze([]) }),
  fullDepth: false,
  includeInternal: false,
  exclude: Object.freeze([]),
  duplicates: 'first',
  symlinks: 'follow',
  git: Object.freeze({ submodules: 'same-host' }),
  agents: Object.freeze({}),
  wellKnown: Object.freeze({ maxIndexSize: '1MiB' }),
});

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isKnownAgent(id: string): boolean {
  return Object.hasOwn(agentConfigs, id);
}

function validateStringArray(
  value: unknown,
  path: string,
  key: string,
  warnings: Diagnostic<unknown>[]
): string[] | undefined {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item.trim())) {
    warnings.push(
      diagnostics.SKILLS_CONFIG_INVALID_VALUE({
        path,
        key,
        expected: 'an array of non-empty strings',
      })
    );
    return undefined;
  }
  return value.map((item) => item.trim());
}

function validateAgentArray(
  value: unknown,
  path: string,
  key: string,
  warnings: Diagnostic<unknown>[]
): string[] | undefined {
  const list = validateStringArray(value, path, key, warnings);
  if (!list) return undefined;
  const valid = Object.keys(agentConfigs);
  const invalid = list.filter((id) => !isKnownAgent(id)).map((id) => sanitizeMetadata(id));
  if (invalid.length > 0) {
    warnings.push(
      diagnostics.SKILLS_CONFIG_INVALID_AGENTS({
        path,
        key,
        invalid,
        valid,
      })
    );
    return undefined;
  }
  return [...new Set(list)];
}

export interface ValidatedConfig {
  config: SkillsConfig;
  warnings: Diagnostic<unknown>[];
}

/** Validate parsed YAML mapping against `SkillsConfig`; warns and drops unknown, disallowed-scope, or invalid keys. */
export function validateRawConfig(
  raw: unknown,
  options: { path: string; layer: ConfigLayer }
): ValidatedConfig {
  const { path, layer } = options;
  const warnings: Diagnostic<unknown>[] = [];

  if (raw === null || raw === undefined) {
    return { config: {}, warnings };
  }

  if (!isPlainObject(raw)) {
    throw diagnostics.SKILLS_CONFIG_PARSE_ERROR({
      path,
      detail: 'config root must be a YAML mapping (object)',
    });
  }

  const config: SkillsConfig = {};
  const validTopLevel = [...TOP_LEVEL_CONFIG_KEYS];

  for (const [key, value] of Object.entries(raw)) {
    if (!validTopLevel.includes(key as (typeof TOP_LEVEL_CONFIG_KEYS)[number])) {
      warnings.push(
        diagnostics.SKILLS_CONFIG_UNKNOWN_KEY({
          path,
          key: sanitizeMetadata(key),
          valid: validTopLevel,
        })
      );
      continue;
    }

    if (layer === 'local' && GLOBAL_ONLY_KEYS.has(key)) {
      warnings.push(diagnostics.SKILLS_CONFIG_LOCAL_KEY_IGNORED({ path, key }));
      continue;
    }

    if (value === undefined || value === null) {
      warnings.push(
        diagnostics.SKILLS_CONFIG_INVALID_VALUE({
          path,
          key,
          expected: 'a non-null value (omit the key to use the default)',
        })
      );
      continue;
    }

    switch (key) {
      case 'scope':
        if (value === 'project' || value === 'global') {
          config.scope = value;
        } else {
          warnings.push(
            diagnostics.SKILLS_CONFIG_INVALID_VALUE({
              path,
              key,
              expected: "'project' or 'global'",
            })
          );
        }
        break;

      case 'telemetry':
        if (typeof value === 'boolean') {
          config.telemetry = value;
        } else {
          warnings.push(
            diagnostics.SKILLS_CONFIG_INVALID_VALUE({
              path,
              key,
              expected: 'a boolean (true or false)',
            })
          );
        }
        break;

      case 'mode':
        if (value === 'auto' || value === 'symlink' || value === 'copy') {
          config.mode = value;
        } else {
          warnings.push(
            diagnostics.SKILLS_CONFIG_INVALID_VALUE({
              path,
              key,
              expected: "'auto', 'symlink', or 'copy'",
            })
          );
        }
        break;

      case 'lockfile':
        if (typeof value === 'boolean') {
          config.lockfile = value;
        } else {
          warnings.push(
            diagnostics.SKILLS_CONFIG_INVALID_VALUE({
              path,
              key,
              expected: 'a boolean (true or false)',
            })
          );
        }
        break;

      case 'gitignore':
        if (value === 'auto' || value === true) {
          config.gitignore = 'auto';
        } else if (value === 'always' || value === false) {
          config.gitignore = value;
        } else {
          warnings.push(
            diagnostics.SKILLS_CONFIG_INVALID_VALUE({
              path,
              key,
              expected: "'auto', 'always', true, or false",
            })
          );
        }
        break;

      case 'audit':
        if (typeof value === 'boolean') {
          config.audit = value;
        } else if (isPlainObject(value)) {
          const auditObj: AuditConfig = {};
          const validAuditKeys = [...AUDIT_SUBKEYS];
          for (const [subKey, subValue] of Object.entries(value)) {
            if (!validAuditKeys.includes(subKey as (typeof AUDIT_SUBKEYS)[number])) {
              warnings.push(
                diagnostics.SKILLS_CONFIG_UNKNOWN_KEY({
                  path,
                  key: `audit.${sanitizeMetadata(subKey)}`,
                  valid: validAuditKeys.map((k) => `audit.${k}`),
                })
              );
              continue;
            }
            if (subKey === 'enabled') {
              if (typeof subValue === 'boolean') {
                auditObj.enabled = subValue;
              } else {
                warnings.push(
                  diagnostics.SKILLS_CONFIG_INVALID_VALUE({
                    path,
                    key: 'audit.enabled',
                    expected: 'a boolean (true or false)',
                  })
                );
              }
            } else if (subKey === 'exclude') {
              const list = validateStringArray(subValue, path, 'audit.exclude', warnings);
              if (list !== undefined) auditObj.exclude = list;
            }
          }
          if (auditObj.enabled !== undefined || auditObj.exclude !== undefined) {
            config.audit = auditObj;
          }
        } else {
          warnings.push(
            diagnostics.SKILLS_CONFIG_INVALID_VALUE({
              path,
              key,
              expected: 'a boolean or { enabled?: boolean, exclude?: string[] }',
            })
          );
        }
        break;

      case 'fullDepth':
        if (typeof value === 'boolean') {
          config.fullDepth = value;
        } else {
          warnings.push(
            diagnostics.SKILLS_CONFIG_INVALID_VALUE({
              path,
              key,
              expected: 'a boolean (true or false)',
            })
          );
        }
        break;

      case 'includeInternal':
        if (typeof value === 'boolean') {
          config.includeInternal = value;
        } else {
          warnings.push(
            diagnostics.SKILLS_CONFIG_INVALID_VALUE({
              path,
              key,
              expected: 'a boolean (true or false)',
            })
          );
        }
        break;

      case 'exclude': {
        const list = validateStringArray(value, path, key, warnings);
        if (list !== undefined) config.exclude = list;
        break;
      }

      case 'duplicates':
        if (value === 'first' || value === 'error') {
          config.duplicates = value;
        } else {
          warnings.push(
            diagnostics.SKILLS_CONFIG_INVALID_VALUE({
              path,
              key,
              expected: "'first' or 'error'",
            })
          );
        }
        break;

      case 'symlinks':
        if (value === 'follow' || value === 'reject') {
          config.symlinks = value;
        } else {
          warnings.push(
            diagnostics.SKILLS_CONFIG_INVALID_VALUE({
              path,
              key,
              expected: "'follow' or 'reject'",
            })
          );
        }
        break;

      case 'git':
        if (isPlainObject(value)) {
          const gitObj: GitConfig = {};
          const validGitKeys = [...GIT_SUBKEYS];
          for (const [subKey, subValue] of Object.entries(value)) {
            if (!validGitKeys.includes(subKey as (typeof GIT_SUBKEYS)[number])) {
              warnings.push(
                diagnostics.SKILLS_CONFIG_UNKNOWN_KEY({
                  path,
                  key: `git.${sanitizeMetadata(subKey)}`,
                  valid: validGitKeys.map((k) => `git.${k}`),
                })
              );
              continue;
            }
            if (subKey === 'minimumAge') {
              if (typeof subValue === 'number' && Number.isSafeInteger(subValue) && subValue >= 0) {
                gitObj.minimumAge = subValue;
              } else {
                warnings.push(
                  diagnostics.SKILLS_CONFIG_INVALID_VALUE({
                    path,
                    key: 'git.minimumAge',
                    expected: 'a non-negative integer in minutes',
                  })
                );
              }
            } else if (subKey === 'verifiedOnly') {
              if (typeof subValue === 'boolean') gitObj.verifiedOnly = subValue;
              else
                warnings.push(
                  diagnostics.SKILLS_CONFIG_INVALID_VALUE({
                    path,
                    key: 'git.verifiedOnly',
                    expected: 'true or false',
                  })
                );
            } else if (subKey === 'submodules') {
              if (subValue === 'same-host' || subValue === 'all') {
                gitObj.submodules = subValue;
              } else {
                warnings.push(
                  diagnostics.SKILLS_CONFIG_INVALID_VALUE({
                    path,
                    key: 'git.submodules',
                    expected: "'same-host' or 'all'",
                  })
                );
              }
            }
          }
          if (Object.keys(gitObj).length) {
            config.git = gitObj;
          }
        } else {
          warnings.push(
            diagnostics.SKILLS_CONFIG_INVALID_VALUE({
              path,
              key,
              expected: "a mapping with git settings (e.g. { submodules: 'same-host' | 'all' })",
            })
          );
        }
        break;

      case 'agents':
        if (isPlainObject(value)) {
          const agentsObj: AgentsConfig = {};
          const validAgentKeys = [...AGENTS_SUBKEYS];
          for (const [subKey, subValue] of Object.entries(value)) {
            if (!validAgentKeys.includes(subKey as (typeof AGENTS_SUBKEYS)[number])) {
              warnings.push(
                diagnostics.SKILLS_CONFIG_UNKNOWN_KEY({
                  path,
                  key: `agents.${sanitizeMetadata(subKey)}`,
                  valid: validAgentKeys.map((k) => `agents.${k}`),
                })
              );
              continue;
            }
            const validated = validateAgentArray(subValue, path, `agents.${subKey}`, warnings);
            if (validated !== undefined) {
              if (subKey === 'include') agentsObj.include = validated;
              else if (subKey === 'exclude') agentsObj.exclude = validated;
              else if (subKey === 'default') agentsObj.default = validated;
            }
          }
          if (
            agentsObj.include !== undefined ||
            agentsObj.exclude !== undefined ||
            agentsObj.default !== undefined
          ) {
            config.agents = agentsObj;
          }
        } else {
          warnings.push(
            diagnostics.SKILLS_CONFIG_INVALID_VALUE({
              path,
              key,
              expected: 'a mapping with include, exclude, and/or default agent lists',
            })
          );
        }
        break;

      case 'wellKnown':
        if (isPlainObject(value)) {
          const wellKnownObj: WellKnownConfig = {};
          const validWellKnownKeys = [...WELL_KNOWN_SUBKEYS];
          for (const [subKey, subValue] of Object.entries(value)) {
            if (!validWellKnownKeys.includes(subKey as (typeof WELL_KNOWN_SUBKEYS)[number])) {
              warnings.push(
                diagnostics.SKILLS_CONFIG_UNKNOWN_KEY({
                  path,
                  key: `wellKnown.${sanitizeMetadata(subKey)}`,
                  valid: validWellKnownKeys.map((k) => `wellKnown.${k}`),
                })
              );
              continue;
            }
            if (parseWellKnownMaxIndexBytes(subValue) !== null) {
              wellKnownObj.maxIndexSize =
                typeof subValue === 'string' ? subValue.trim() : (subValue as number);
            } else {
              warnings.push(
                diagnostics.SKILLS_CONFIG_INVALID_VALUE({
                  path,
                  key: 'wellKnown.maxIndexSize',
                  expected: WELLKNOWN_MAX_INDEX_EXPECTED,
                })
              );
            }
          }
          if (wellKnownObj.maxIndexSize !== undefined) {
            config.wellKnown = wellKnownObj;
          }
        } else {
          warnings.push(
            diagnostics.SKILLS_CONFIG_INVALID_VALUE({
              path,
              key,
              expected: 'a mapping with wellKnown settings (e.g. { maxIndexSize: "8MiB" })',
            })
          );
        }
        break;
    }
  }

  return { config, warnings };
}

export function normalizeAuditFields(value: boolean | AuditConfig | undefined): AuditConfig {
  if (value === undefined) return {};
  if (typeof value === 'boolean') return { enabled: value };
  return {
    ...(value.enabled !== undefined && { enabled: value.enabled }),
    ...(value.exclude !== undefined && { exclude: [...value.exclude] }),
  };
}

export function isAuditExcluded(
  exclude: readonly string[] | undefined,
  ownerRepo: string,
  skillSlug?: string
): boolean {
  if (!exclude || exclude.length === 0) return false;
  const repoLower = ownerRepo.toLowerCase();
  const skillLower = skillSlug?.toLowerCase();
  for (const rawEntry of exclude) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    const atIndex = entry.indexOf('@');
    if (atIndex === -1) {
      if (entry === repoLower) return true;
    } else if (skillLower !== undefined) {
      const entryRepo = entry.slice(0, atIndex);
      const entrySkill = entry.slice(atIndex + 1);
      if (entryRepo === repoLower && (entrySkill === '*' || entrySkill === skillLower)) {
        return true;
      }
    }
  }
  return false;
}
