import { randomBytes } from 'crypto';
import { existsSync } from 'fs';
import { mkdir, readFile, realpath, rename, rm, writeFile } from 'fs/promises';
import { dirname, join, relative, resolve, sep } from 'path';
import { isMap, parseDocument, type Document } from 'yaml';
import { agents as agentConfigs } from '../agents/definitions.ts';
import { diagnostics } from '../diagnostics.ts';
import { splitExcludePatterns } from '../skills/discovery.ts';
import { stripTerminalEscapes } from '../skills/sanitize.ts';
import { WELLKNOWN_MAX_INDEX_EXPECTED, parseWellKnownMaxIndexBytes } from '../sources/wellknown.ts';
import { CONFIG_SCHEMA_URL } from './paths.ts';
import { CONFIG_KEY_PATHS, isGlobalOnlyKeyPath, type ConfigKeyPath } from './schema.ts';

function isValidKeyPath(key: string): key is ConfigKeyPath {
  return (CONFIG_KEY_PATHS as readonly string[]).includes(key);
}

export function assertValidConfigKey(key: string): asserts key is ConfigKeyPath {
  if (!isValidKeyPath(key)) {
    throw diagnostics.SKILLS_CONFIG_UNKNOWN_SET_KEY({
      key,
      valid: [...CONFIG_KEY_PATHS],
    });
  }
}

function parseBooleanValue(raw: string, key: string): boolean {
  const lower = raw.trim().toLowerCase();
  if (lower === 'true' || lower === '1' || lower === 'yes') return true;
  if (lower === 'false' || lower === '0' || lower === 'no') return false;
  throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
    option: key,
    expected: "'true' or 'false'",
  });
}

function parseListInput(rawValues: readonly string[]): string[] {
  const items: string[] = [];
  for (const part of rawValues) {
    for (const token of part.split(',')) {
      const trimmed = token.trim();
      if (trimmed) items.push(trimmed);
    }
  }
  return [...new Set(items)];
}

/** Parse and validate CLI value arguments for `skills config set <key> <value...>`. */
export function parseConfigSetValue(key: ConfigKeyPath, rawValues: readonly string[]): unknown {
  if (rawValues.length === 0) {
    throw diagnostics.SKILLS_OPTION_REQUIRES_VALUE({ option: key, value: 'a value' });
  }
  const single = () => {
    if (rawValues.length > 1) {
      throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
        option: key,
        expected: 'a single value',
      });
    }
    return rawValues[0]!;
  };

  switch (key) {
    case 'scope': {
      const value = single();
      if (value !== 'project' && value !== 'global') {
        throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
          option: key,
          expected: "'project' or 'global'",
        });
      }
      return value;
    }
    case 'mode': {
      const value = single();
      if (value !== 'auto' && value !== 'symlink' && value !== 'copy') {
        throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
          option: key,
          expected: "'auto', 'symlink', or 'copy'",
        });
      }
      return value;
    }
    case 'gitignore': {
      const value = single().trim().toLowerCase();
      if (value === 'auto' || value === 'true') return 'auto';
      if (value === 'always') return 'always';
      if (value === 'false' || value === 'never') return false;
      throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
        option: key,
        expected: "'auto', 'always', true, or false",
      });
    }
    case 'duplicates': {
      const value = single();
      if (value !== 'first' && value !== 'error') {
        throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
          option: key,
          expected: "'first' or 'error'",
        });
      }
      return value;
    }
    case 'symlinks': {
      const value = single();
      if (value !== 'follow' && value !== 'reject') {
        throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
          option: key,
          expected: "'follow' or 'reject'",
        });
      }
      return value;
    }
    case 'git.submodules': {
      const value = single();
      if (value !== 'same-host' && value !== 'all') {
        throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
          option: key,
          expected: "'same-host' or 'all'",
        });
      }
      return value;
    }
    case 'telemetry':
    case 'lockfile':
    case 'fullDepth':
    case 'includeInternal':
    case 'audit':
    case 'audit.enabled':
      return parseBooleanValue(single(), key);
    case 'audit.exclude': {
      const items = parseListInput(rawValues);
      if (items.length === 0) {
        throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
          option: key,
          expected: 'one or more owner/repo or owner/repo@skill entries',
        });
      }
      return items;
    }
    case 'exclude': {
      const items = [...new Set(rawValues.flatMap(splitExcludePatterns))];
      if (items.length === 0) {
        throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
          option: key,
          expected: 'one or more skill names or glob patterns',
        });
      }
      return items;
    }
    case 'agents.include':
    case 'agents.exclude':
    case 'agents.default': {
      const items = parseListInput(rawValues);
      if (items.length === 0) {
        throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
          option: key,
          expected: 'one or more valid agent IDs',
        });
      }
      const valid = Object.keys(agentConfigs);
      const invalid = items.filter((id) => !Object.hasOwn(agentConfigs, id));
      if (invalid.length > 0) {
        throw diagnostics.SKILLS_INVALID_AGENTS({ invalid, valid });
      }
      return items;
    }
    case 'wellKnown.maxIndexSize': {
      const value = single().trim();
      if (parseWellKnownMaxIndexBytes(value) === null) {
        throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
          option: key,
          expected: WELLKNOWN_MAX_INDEX_EXPECTED,
        });
      }
      return /^\d+$/.test(value) ? Number(value) : value;
    }
  }
}

async function resolveSafeWriteTarget(
  filePath: string,
  scope: 'local' | 'global'
): Promise<string> {
  if (!existsSync(filePath)) return filePath;
  const target = await realpath(filePath).catch(() => filePath);
  if (scope === 'local') {
    const baseDir = await realpath(dirname(filePath)).catch(() => resolve(dirname(filePath)));
    const rel = relative(baseDir, target);
    if (rel.startsWith('..') || rel.includes(`${sep}..${sep}`) || rel === '..') {
      throw diagnostics.SKILLS_CONFIG_PARSE_ERROR({
        path: filePath,
        detail: 'local config symlink points outside the project directory',
      });
    }
  }
  return target;
}

async function atomicWriteFile(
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

async function loadDocumentForEdit(filePath: string): Promise<Document> {
  if (!existsSync(filePath)) {
    return parseDocument(`# yaml-language-server: $schema=${CONFIG_SCHEMA_URL}\n{}\n`);
  }
  const content = await readFile(filePath, 'utf-8');
  const doc: Document = parseDocument(content, { prettyErrors: false });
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
  if (doc.contents === null) {
    doc.contents = doc.createNode({});
  } else if (!isMap(doc.contents)) {
    throw diagnostics.SKILLS_CONFIG_PARSE_ERROR({
      path: filePath,
      detail: 'config root must be a YAML mapping (object)',
    });
  }
  return doc;
}

function serializeDocument(doc: Document): string {
  const output = doc.toString();
  return output.endsWith('\n') ? output : `${output}\n`;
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
  const doc = await loadDocumentForEdit(filePath);
  const pathParts = key.split('.');

  if (pathParts[0] === 'audit' && pathParts.length === 2) {
    // If `audit` is currently stored as a scalar boolean (e.g. `audit: false`),
    // expand it to a map while preserving its enabled state.
    const existingAudit = doc.get('audit');
    if (typeof existingAudit === 'boolean') {
      doc.set('audit', doc.createNode({ enabled: existingAudit }));
    }
  }

  doc.setIn(pathParts, parsedValue);
  await atomicWriteFile(filePath, serializeDocument(doc), options.scope);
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

  const doc = await loadDocumentForEdit(filePath);
  const pathParts = key.split('.');

  if (pathParts[0] === 'audit' && pathParts.length === 2) {
    const existingAudit = doc.get('audit');
    if (typeof existingAudit === 'boolean') {
      if (pathParts[1] === 'enabled') {
        doc.delete('audit');
        await atomicWriteFile(filePath, serializeDocument(doc), scope);
        return true;
      }
      return false;
    }
  }

  const deleted = doc.deleteIn(pathParts);
  if (!deleted) return false;

  if (pathParts.length === 2) {
    const parent = doc.get(pathParts[0]!, true);
    if (isMap(parent) && parent.items.length === 0) {
      doc.delete(pathParts[0]!);
    }
  }

  await atomicWriteFile(filePath, serializeDocument(doc), scope);
  return true;
}

export function buildStarterConfigTemplate(scope: 'local' | 'global'): string {
  if (scope === 'global') {
    return [
      `# yaml-language-server: $schema=${CONFIG_SCHEMA_URL}`,
      '# Global skills CLI configuration (~/.config/skills/config.yaml)',
      '# Local project settings in ./skills.config.yaml override these per key',
      '# (except global-only keys: scope, telemetry, audit, git).',
      '',
      '# Default scope for commands: project | global',
      '# scope: global',
      '',
      '# Send anonymous usage telemetry: true | false',
      '# telemetry: true',
      '',
      '# Install method: auto | symlink | copy',
      '# mode: auto',
      '',
      '# Manage .gitignore entries for project skills: auto | always | false',
      '# gitignore: auto',
      '',
      '# Security audit checks: true | false | { enabled, exclude }',
      '# audit:',
      '#   enabled: true',
      '#   exclude:',
      '#     - owner/repo',
      '',
      '# Skill names or glob patterns to skip when installing',
      '# exclude: []',
      '',
      '# Git clone settings',
      '# git:',
      '#   submodules: same-host   # same-host | all',
      '',
      '# Target agent rules',
      '# agents:',
      '#   include: [claude-code, codex]',
      '#   exclude: []',
      '#   default: [claude-code]',
      '',
      '# Well-known discovery endpoints (default: 1MiB, max: 64MiB)',
      '# wellKnown:',
      '#   maxIndexSize: 1MiB',
      '',
    ].join('\n');
  }

  return [
    `# yaml-language-server: $schema=${CONFIG_SCHEMA_URL}`,
    '# Project skills CLI configuration (./skills.config.yaml)',
    '# Note: global-only keys (scope, telemetry, audit, git) belong in ~/.config/skills/config.yaml.',
    '',
    '# Install method: auto | symlink | copy',
    '# mode: auto',
    '',
    '# Update skills-lock.json on install/remove: true | false',
    '# lockfile: true',
    '',
    '# Manage .gitignore entries for project skills: auto | always | false',
    '# gitignore: auto',
    '',
    '# Strictness & discovery',
    '# fullDepth: false',
    '# includeInternal: false',
    '# exclude: []',
    '# duplicates: first   # first | error',
    '# symlinks: follow    # follow | reject',
    '',
    '# Target agent rules',
    '# agents:',
    '#   include: [claude-code, codex]',
    '#   exclude: []',
    '#   default: [claude-code]',
    '',
    '# Well-known discovery endpoints (default: 1MiB, max: 64MiB)',
    '# wellKnown:',
    '#   maxIndexSize: 1MiB',
    '',
  ].join('\n');
}

/** Create a starter YAML config file at `filePath`. */
export async function initConfigFile(
  filePath: string,
  options: { scope: 'local' | 'global'; force?: boolean }
): Promise<void> {
  if (existsSync(filePath) && !options.force) {
    throw diagnostics.SKILLS_CONFIG_FILE_EXISTS({ path: filePath });
  }
  await atomicWriteFile(filePath, buildStarterConfigTemplate(options.scope), options.scope);
}
