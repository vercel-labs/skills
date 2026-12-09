import { randomBytes } from 'crypto';
import { existsSync } from 'fs';
import { mkdir, readFile, realpath, rename, rm, writeFile } from 'fs/promises';
import { dirname, join } from 'path';
import { isMap, parseDocument, type Document } from 'yaml';
import { agents as agentConfigs } from '../agents/definitions.ts';
import { diagnostics } from '../diagnostics.ts';
import { stripTerminalEscapes } from '../skills/sanitize.ts';
import { CONFIG_SCHEMA_URL } from './paths.ts';
import {
  CONFIG_ENUM_SPECS,
  CONFIG_KEY_PATHS,
  assertLocalConfigInsideDir,
  isGlobalOnlyKeyPath,
  type ConfigKeyPath,
} from './schema.ts';

export function assertValidConfigKey(key: string): asserts key is ConfigKeyPath {
  if (!(CONFIG_KEY_PATHS as readonly string[]).includes(key)) {
    throw diagnostics.SKILLS_CONFIG_UNKNOWN_SET_KEY({
      key,
      valid: [...CONFIG_KEY_PATHS],
    });
  }
}

/** Parse and validate CLI value arguments for `skills config set <key> <value...>`. */
export function parseConfigSetValue(key: ConfigKeyPath, rawValues: readonly string[]): unknown {
  if (rawValues.length === 0) {
    throw diagnostics.SKILLS_OPTION_REQUIRES_VALUE({ option: key, value: 'a value' });
  }

  const failInvalidValue = (expected: string): never => {
    throw diagnostics.SKILLS_INVALID_OPTION_VALUE({ option: key, expected });
  };

  const requireSingleValue = (): string => {
    if (rawValues.length > 1) failInvalidValue('a single value');
    return rawValues[0]!;
  };

  const enumSpec = CONFIG_ENUM_SPECS[key];
  if (enumSpec) {
    const value = requireSingleValue();
    return enumSpec.values.includes(value) ? value : failInvalidValue(enumSpec.expected);
  }

  if (key === 'gitignore') {
    const value = requireSingleValue().trim().toLowerCase();
    if (value === 'auto' || value === 'true') return 'auto';
    if (value === 'always') return 'always';
    if (value === 'false' || value === 'never') return false;
    failInvalidValue("'auto', 'always', true, or false");
  }

  if (key === 'audit.exclude' || key.startsWith('agents.')) {
    const items = [
      ...new Set(
        rawValues
          .flatMap((part) => part.split(','))
          .map((token) => token.trim())
          .filter(Boolean)
      ),
    ];
    if (items.length === 0) {
      failInvalidValue(
        key === 'audit.exclude'
          ? 'one or more owner/repo or owner/repo@skill entries'
          : 'one or more valid agent IDs'
      );
    }
    if (key.startsWith('agents.')) {
      const invalid = items.filter((id) => !Object.hasOwn(agentConfigs, id));
      if (invalid.length > 0) {
        throw diagnostics.SKILLS_INVALID_AGENTS({
          invalid,
          valid: Object.keys(agentConfigs),
        });
      }
    }
    return items;
  }

  const normalizedBool = requireSingleValue().trim().toLowerCase();
  if (normalizedBool === 'true' || normalizedBool === '1' || normalizedBool === 'yes') {
    return true;
  }
  if (normalizedBool === 'false' || normalizedBool === '0' || normalizedBool === 'no') {
    return false;
  }
  failInvalidValue("'true' or 'false'");
}

function parseYamlDocument(filePath: string, content: string): Document {
  const doc: Document = parseDocument(content, { prettyErrors: false });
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
  return doc;
}

async function resolveSafeWriteTarget(
  filePath: string,
  scope: 'local' | 'global'
): Promise<string> {
  if (!existsSync(filePath)) return filePath;
  if (scope === 'local') {
    return assertLocalConfigInsideDir(filePath, dirname(filePath));
  }
  // Write through a symlinked global config (e.g. one tracked in dotfiles).
  return realpath(filePath).catch(() => filePath);
}

async function atomicWriteConfigFile(
  filePath: string,
  content: string,
  scope: 'local' | 'global'
): Promise<void> {
  const target = await resolveSafeWriteTarget(filePath, scope);
  await mkdir(dirname(target), { recursive: true });
  const tempPath = join(
    dirname(target),
    `.skills-config-${process.pid}-${randomBytes(8).toString('hex')}.tmp`
  );
  try {
    await writeFile(tempPath, content, { encoding: 'utf-8', flag: 'wx', mode: 0o600 });
    await rename(tempPath, target);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

function isScalarAuditSubkey(doc: Document, pathParts: string[]): boolean {
  return (
    pathParts[0] === 'audit' && pathParts.length === 2 && typeof doc.get('audit') === 'boolean'
  );
}

async function editConfigDocument<R>(
  filePath: string,
  scope: 'local' | 'global',
  mutate: (doc: Document) => R
): Promise<R> {
  const doc = existsSync(filePath)
    ? parseYamlDocument(filePath, await readFile(filePath, 'utf-8'))
    : parseDocument(`# yaml-language-server: $schema=${CONFIG_SCHEMA_URL}\n{}\n`);

  if (doc.contents === null) {
    doc.contents = doc.createNode({});
  } else if (!isMap(doc.contents)) {
    throw diagnostics.SKILLS_CONFIG_PARSE_ERROR({
      path: filePath,
      detail: 'config root must be a YAML mapping (object)',
    });
  }

  const result = mutate(doc);
  if (result !== false) {
    const serialized = doc.toString();
    await atomicWriteConfigFile(
      filePath,
      serialized.endsWith('\n') ? serialized : `${serialized}\n`,
      scope
    );
  }
  return result;
}

/**
 * Set a single config key in `filePath`, preserving existing YAML comments and formatting.
 */
export async function setConfigValue(
  filePath: string,
  key: string,
  rawValues: readonly string[],
  options: { scope: 'local' | 'global' }
): Promise<unknown> {
  assertValidConfigKey(key);
  if (options.scope === 'local' && isGlobalOnlyKeyPath(key)) {
    throw diagnostics.SKILLS_CONFIG_KEY_GLOBAL_ONLY({ key });
  }

  const parsedValue = parseConfigSetValue(key, rawValues);
  const pathParts = key.split('.');
  await editConfigDocument(filePath, options.scope, (doc) => {
    // If `audit` is currently stored as a scalar boolean (e.g. `audit: false`),
    // expand it to a map while preserving its enabled state.
    if (isScalarAuditSubkey(doc, pathParts)) {
      doc.set('audit', doc.createNode({ enabled: doc.get('audit') }));
    }
    doc.setIn(pathParts, parsedValue);
  });
  return parsedValue;
}

/**
 * Remove a key from `filePath`, preserving comments and pruning empty parent maps.
 * Returns `true` if the key existed and was removed, `false` otherwise.
 */
export async function unsetConfigValue(
  filePath: string,
  key: string,
  scope: 'local' | 'global' = 'local'
): Promise<boolean> {
  assertValidConfigKey(key);
  if (!existsSync(filePath)) return false;

  const pathParts = key.split('.');
  return editConfigDocument(filePath, scope, (doc) => {
    if (isScalarAuditSubkey(doc, pathParts)) {
      if (pathParts[1] !== 'enabled') return false;
      doc.delete('audit');
      return true;
    }
    if (!doc.deleteIn(pathParts)) return false;
    const parent = pathParts.length === 2 ? doc.get(pathParts[0]!, true) : null;
    if (isMap(parent) && parent.items.length === 0) {
      doc.delete(pathParts[0]!);
    }
    return true;
  });
}

export function buildStarterConfigTemplate(scope: 'local' | 'global'): string {
  const header = `# yaml-language-server: $schema=${CONFIG_SCHEMA_URL}\n`;
  const body =
    scope === 'global'
      ? `# Global skills CLI configuration (~/.config/skills/config.yaml)
# Local project settings in ./skills.config.yaml override these per key
# (except global-only keys: scope, telemetry, audit).

# Default scope for commands: project | global
# scope: global

# Send anonymous usage telemetry: true | false
# telemetry: true

# Install method: auto | symlink | copy
# mode: auto

# Manage .gitignore entries for project skills: auto | always | false
# gitignore: auto

# Security audit checks: true | false | { enabled, exclude }
# audit:
#   enabled: true
#   exclude:
#     - owner/repo

`
      : `# Project skills CLI configuration (./skills.config.yaml)
# Note: global-only keys (scope, telemetry, audit) belong in ~/.config/skills/config.yaml.

# Install method: auto | symlink | copy
# mode: auto

# Update skills-lock.json on install/remove: true | false
# lockfile: true

# Manage .gitignore entries for project skills: auto | always | false
# gitignore: auto

# Strictness & discovery
# fullDepth: false
# includeInternal: false
# duplicates: first   # first | error
# symlinks: follow    # follow | reject

`;
  const agentsSection = `# Target agent rules
# agents:
#   include: [claude-code, codex]
#   exclude: []
#   default: [claude-code]
`;
  return header + body + agentsSection;
}

export async function initConfigFile(
  filePath: string,
  options: { scope: 'local' | 'global'; force?: boolean }
): Promise<void> {
  if (existsSync(filePath) && !options.force) {
    throw diagnostics.SKILLS_CONFIG_FILE_EXISTS({ path: filePath });
  }
  await atomicWriteConfigFile(filePath, buildStarterConfigTemplate(options.scope), options.scope);
}
