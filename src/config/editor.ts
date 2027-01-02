import { randomBytes } from 'crypto';
import { existsSync } from 'fs';
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'fs/promises';
import { dirname, join, resolve } from 'path';
import { isMap, isScalar, LineCounter, parseDocument, type Document } from 'yaml';
import { agents as agentConfigs } from '../agents/definitions.ts';
import { diagnostics } from '../diagnostics.ts';
import { withFileLock } from '../lock/file.ts';
import { splitExcludePatterns } from '../skills/discovery.ts';
import { stripTerminalEscapes } from '../skills/sanitize.ts';
import { WELLKNOWN_MAX_INDEX_EXPECTED, parseWellKnownMaxIndexBytes } from '../sources/wellknown.ts';
import { isPathInsideDir } from './loader.ts';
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
    case 'git.minimumAge': {
      const raw = single().trim();
      if (!/^[0-9]+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
        throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
          option: key,
          expected: 'a non-negative integer in minutes',
        });
      }
      return Number(raw);
    }
    case 'git.verifiedOnly':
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
  const linkStat = await lstat(filePath).catch(() => null);
  if (!linkStat) return filePath;
  if (scope === 'local') {
    const baseDir = await realpath(dirname(filePath)).catch(() => resolve(dirname(filePath)));
    const target = await realpath(filePath).catch(() => null);
    if (!target || !isPathInsideDir(target, baseDir)) {
      throw diagnostics.SKILLS_CONFIG_PARSE_ERROR({
        path: filePath,
        detail: 'local config symlink points outside the project directory',
      });
    }
    return target;
  }
  return realpath(filePath).catch(() => filePath);
}

async function withConfigLock<T>(
  filePath: string,
  scope: 'local' | 'global',
  fn: (target: string) => Promise<T>
): Promise<T> {
  const target = await resolveSafeWriteTarget(filePath, scope);
  await mkdir(dirname(target), { recursive: true });
  return withFileLock(target, diagnostics.SKILLS_CONFIG_LOCK_BUSY, () => fn(target));
}

async function atomicWriteTarget(target: string, content: string): Promise<void> {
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
  const lineCounter = new LineCounter();
  const doc: Document = parseDocument(content, { prettyErrors: false, lineCounter });
  if (doc.errors.length > 0) {
    const first = doc.errors[0]!;
    const { line, col } = lineCounter.linePos(first.pos[0]);
    throw diagnostics.SKILLS_CONFIG_PARSE_ERROR({
      path: filePath,
      line,
      col,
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

/** Whether `section` holds a map to edit; an empty section (`agents:`) counts as unset. */
function hasSection(doc: Document, section: string, filePath: string): boolean {
  const node = doc.get(section, true);
  if (isMap(node)) return true;
  if (node == null || (isScalar(node) && node.value === null)) return false;
  throw diagnostics.SKILLS_CONFIG_PARSE_ERROR({
    path: filePath,
    detail: `"${section}" must be a YAML mapping (object)`,
  });
}

function serializeDocument(doc: Document): string {
  const output = doc.toString();
  return output.endsWith('\n') ? output : `${output}\n`;
}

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

  return withConfigLock(filePath, options.scope, async (target) => {
    const doc = await loadDocumentForEdit(target);

    if (pathParts[0] === 'audit' && pathParts.length === 2) {
      // Expand boolean `audit` to a map before setting nested keys.
      const existingAudit = doc.get('audit');
      if (typeof existingAudit === 'boolean') {
        doc.set('audit', doc.createNode({ enabled: existingAudit }));
      }
    }

    const section = pathParts[0]!;
    if (pathParts.length === 2 && !hasSection(doc, section, target)) {
      // Comments below an empty `agents:` belong to its null value; carry them over.
      const empty = doc.get(section, true);
      const map = doc.createNode({});
      if (isScalar(empty)) map.comment = empty.comment;
      doc.set(section, map);
    }

    doc.setIn(pathParts, parsedValue);
    await atomicWriteTarget(target, serializeDocument(doc));
    return parsedValue;
  });
}

export async function unsetConfigValue(
  filePath: string,
  key: string,
  scope: 'local' | 'global' = 'local'
): Promise<boolean> {
  assertValidConfigKey(key);
  if (!existsSync(filePath)) return false;

  const pathParts = key.split('.');
  return withConfigLock(filePath, scope, async (target) => {
    if (!existsSync(target)) return false;
    const doc = await loadDocumentForEdit(target);

    if (pathParts[0] === 'audit' && pathParts.length === 2) {
      const existingAudit = doc.get('audit');
      if (typeof existingAudit === 'boolean') {
        if (pathParts[1] === 'enabled') {
          doc.delete('audit');
          await atomicWriteTarget(target, serializeDocument(doc));
          return true;
        }
        return false;
      }
    }

    if (pathParts.length === 2 && !hasSection(doc, pathParts[0]!, target)) return false;

    const deleted = doc.deleteIn(pathParts);
    if (!deleted) return false;

    if (pathParts.length === 2) {
      const parent = doc.get(pathParts[0]!, true);
      if (isMap(parent) && parent.items.length === 0) {
        doc.delete(pathParts[0]!);
      }
    }

    await atomicWriteTarget(target, serializeDocument(doc));
    return true;
  });
}

export function buildStarterConfigTemplate(scope: 'local' | 'global'): string {
  if (scope === 'global') {
    return [
      `# yaml-language-server: $schema=${CONFIG_SCHEMA_URL}`,
      '# Global skills CLI configuration',
      '# Project settings take precedence for each key.',
      '# Only the global config can set scope, telemetry, audit and git.',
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
      '#   minimumAge: 0           # minutes, enables verification when positive',
      '#   verifiedOnly: true      # require GitHub-verified commits',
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
    '# Project skills CLI configuration',
    '# Set scope, telemetry, audit and git in the global config only.',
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

export async function initConfigFile(
  filePath: string,
  options: { scope: 'local' | 'global'; force?: boolean }
): Promise<void> {
  if (existsSync(filePath) && !options.force) {
    throw diagnostics.SKILLS_CONFIG_FILE_EXISTS({ path: filePath });
  }
  await withConfigLock(filePath, options.scope, async (target) => {
    if (existsSync(target) && !options.force) {
      throw diagnostics.SKILLS_CONFIG_FILE_EXISTS({ path: filePath });
    }
    await atomicWriteTarget(target, buildStarterConfigTemplate(options.scope));
  });
}
