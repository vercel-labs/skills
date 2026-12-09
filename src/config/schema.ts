import { realpath } from 'fs/promises';
import { relative, resolve, sep } from 'path';
import type { Diagnostic } from 'nostics';
import { agents as agentConfigs } from '../agents/definitions.ts';
import type {
  AgentsConfig,
  AuditConfig,
  GitignoreMode,
  InstallMode,
  Scope,
  SkillsConfig,
} from '../api/types.ts';
import { diagnostics } from '../diagnostics.ts';
import { sanitizeMetadata } from '../skills/sanitize.ts';

export type ConfigLayer = 'local' | 'global' | 'file';

export const GLOBAL_ONLY_KEYS = new Set<string>(['scope', 'telemetry', 'audit']);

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
  'duplicates',
  'symlinks',
  'agents',
] as const;

export const AUDIT_SUBKEYS = ['enabled', 'exclude'] as const;
export const AGENTS_SUBKEYS = ['include', 'exclude', 'default'] as const;

/** All dot-path keys accepted by `skills config get / set / unset`. */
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
  'duplicates',
  'symlinks',
  'agents.include',
  'agents.exclude',
  'agents.default',
] as const;

export type ConfigKeyPath = (typeof CONFIG_KEY_PATHS)[number];

export interface NormalizedAuditConfig {
  enabled: boolean;
  exclude: readonly string[];
}

export interface ValidatedConfig {
  config: SkillsConfig;
  warnings: Diagnostic<unknown>[];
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
  duplicates: 'first' | 'error';
  symlinks: 'follow' | 'reject';
  agents: AgentsConfig;
}> = Object.freeze({
  scope: 'project',
  telemetry: true,
  mode: 'auto',
  lockfile: true,
  gitignore: 'auto',
  audit: Object.freeze({ enabled: true, exclude: Object.freeze([]) }),
  fullDepth: false,
  includeInternal: false,
  duplicates: 'first',
  symlinks: 'follow',
  agents: Object.freeze({}),
});

export const CONFIG_ENUM_SPECS: Record<string, { values: readonly string[]; expected: string }> = {
  scope: { values: ['project', 'global'], expected: "'project' or 'global'" },
  mode: { values: ['auto', 'symlink', 'copy'], expected: "'auto', 'symlink', or 'copy'" },
  duplicates: { values: ['first', 'error'], expected: "'first' or 'error'" },
  symlinks: { values: ['follow', 'reject'], expected: "'follow' or 'reject'" },
};

const BOOLEAN_CONFIG_KEYS = new Set(['telemetry', 'lockfile', 'fullDepth', 'includeInternal']);
const EXPECTED_BOOLEAN = 'a boolean (true or false)';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Resolve `filePath` and verify that a local config symlink stays within `baseDir`,
 * preventing an untrusted repo's `skills.config.yaml` from pointing at files outside the project.
 */
export async function assertLocalConfigInsideDir(
  filePath: string,
  baseDir: string
): Promise<string> {
  const [resolvedBase, resolvedTarget] = await Promise.all([
    realpath(baseDir).catch(() => resolve(baseDir)),
    realpath(filePath).catch(() => null),
  ]);
  const rel = resolvedTarget ? relative(resolvedBase, resolvedTarget) : '..';
  if (!resolvedTarget || rel === '..' || rel.startsWith('..') || rel.includes(`${sep}..${sep}`)) {
    throw diagnostics.SKILLS_CONFIG_PARSE_ERROR({
      path: filePath,
      detail: 'local config symlink points outside the project directory',
    });
  }
  return resolvedTarget;
}

export function validateRawConfig(
  raw: unknown,
  context: { path: string; layer: ConfigLayer }
): ValidatedConfig {
  const { path, layer } = context;
  const warnings: Diagnostic<unknown>[] = [];

  if (raw == null) {
    return { config: {}, warnings };
  }
  if (!isPlainObject(raw)) {
    throw diagnostics.SKILLS_CONFIG_PARSE_ERROR({
      path,
      detail: 'config root must be a YAML mapping (object)',
    });
  }

  const config: SkillsConfig = {};
  const validTopLevelKeys = [...TOP_LEVEL_CONFIG_KEYS];

  const recordInvalidValue = (key: string, expected: string) => {
    warnings.push(diagnostics.SKILLS_CONFIG_INVALID_VALUE({ path, key, expected }));
  };

  const recordUnknownKey = (key: string, valid: string[]) => {
    warnings.push(diagnostics.SKILLS_CONFIG_UNKNOWN_KEY({ path, key, valid }));
  };

  const parseNonEmptyStringArray = (value: unknown, key: string): string[] | undefined => {
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item.trim())) {
      recordInvalidValue(key, 'an array of non-empty strings');
      return undefined;
    }
    return value.map((item) => item.trim());
  };

  const validateSubkeys = (
    parentKey: string,
    mapping: Record<string, unknown>,
    allowedSubkeys: readonly string[],
    handleEntry: (subkey: string, subvalue: unknown) => void
  ) => {
    for (const [subkey, subvalue] of Object.entries(mapping)) {
      if (allowedSubkeys.includes(subkey)) {
        handleEntry(subkey, subvalue);
      } else {
        recordUnknownKey(
          `${parentKey}.${sanitizeMetadata(subkey)}`,
          allowedSubkeys.map((key) => `${parentKey}.${key}`)
        );
      }
    }
  };

  for (const [key, value] of Object.entries(raw)) {
    if (!validTopLevelKeys.includes(key as (typeof TOP_LEVEL_CONFIG_KEYS)[number])) {
      recordUnknownKey(sanitizeMetadata(key), validTopLevelKeys);
      continue;
    }
    if (layer === 'local' && GLOBAL_ONLY_KEYS.has(key)) {
      warnings.push(diagnostics.SKILLS_CONFIG_LOCAL_KEY_IGNORED({ path, key }));
      continue;
    }
    if (value == null) {
      recordInvalidValue(key, 'a non-null value (omit the key to use the default)');
      continue;
    }

    const enumSpec = CONFIG_ENUM_SPECS[key];
    if (enumSpec) {
      if (typeof value === 'string' && enumSpec.values.includes(value)) {
        (config as Record<string, unknown>)[key] = value;
      } else {
        recordInvalidValue(key, enumSpec.expected);
      }
      continue;
    }

    if (BOOLEAN_CONFIG_KEYS.has(key)) {
      if (typeof value === 'boolean') {
        (config as Record<string, unknown>)[key] = value;
      } else {
        recordInvalidValue(key, EXPECTED_BOOLEAN);
      }
      continue;
    }

    if (key === 'gitignore') {
      if (value === 'auto' || value === true) {
        config.gitignore = 'auto';
      } else if (value === 'always' || value === false) {
        config.gitignore = value;
      } else {
        recordInvalidValue(key, "'auto', 'always', true, or false");
      }
      continue;
    }

    if (key === 'audit') {
      if (typeof value === 'boolean') {
        config.audit = value;
      } else if (!isPlainObject(value)) {
        recordInvalidValue(key, 'a boolean or { enabled?: boolean, exclude?: string[] }');
      } else {
        const auditConfig: AuditConfig = {};
        validateSubkeys('audit', value, AUDIT_SUBKEYS, (subkey, subvalue) => {
          if (subkey === 'enabled') {
            if (typeof subvalue === 'boolean') {
              auditConfig.enabled = subvalue;
            } else {
              recordInvalidValue('audit.enabled', EXPECTED_BOOLEAN);
            }
          } else {
            const list = parseNonEmptyStringArray(subvalue, 'audit.exclude');
            if (list) auditConfig.exclude = list;
          }
        });
        if (Object.keys(auditConfig).length > 0) {
          config.audit = auditConfig;
        }
      }
      continue;
    }

    if (key === 'agents') {
      if (!isPlainObject(value)) {
        recordInvalidValue(key, 'a mapping with include, exclude, and/or default agent lists');
        continue;
      }
      const agentsConfig: AgentsConfig = {};
      validateSubkeys('agents', value, AGENTS_SUBKEYS, (subkey, subvalue) => {
        const list = parseNonEmptyStringArray(subvalue, `agents.${subkey}`);
        if (!list) return;
        const invalid = list.filter((id) => !Object.hasOwn(agentConfigs, id)).map(sanitizeMetadata);
        if (invalid.length > 0) {
          warnings.push(
            diagnostics.SKILLS_CONFIG_INVALID_AGENTS({
              path,
              key: `agents.${subkey}`,
              invalid,
              valid: Object.keys(agentConfigs),
            })
          );
        } else {
          agentsConfig[subkey as keyof AgentsConfig] = [...new Set(list)];
        }
      });
      if (Object.keys(agentsConfig).length > 0) {
        config.agents = agentsConfig;
      }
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
  const repo = ownerRepo.toLowerCase();
  const skill = skillSlug?.toLowerCase();

  return exclude.some((rawEntry) => {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) return false;
    const atIndex = entry.indexOf('@');
    if (atIndex === -1) return entry === repo;
    if (skill === undefined) return false;
    const entryRepo = entry.slice(0, atIndex);
    const entrySkill = entry.slice(atIndex + 1);
    return entryRepo === repo && (entrySkill === '*' || entrySkill === skill);
  });
}
