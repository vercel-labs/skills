import { spawnSync } from 'child_process';
import { existsSync } from 'fs';
import {
  CONFIG_KEY_PATHS,
  assertValidConfigKey,
  discoverConfigFile,
  getEffectiveConfigValue,
  getGlobalConfigPath,
  getLocalConfigPath,
  getRawConfigValue,
  initConfigFile,
  loadConfigLayers,
  readConfigFile,
  setConfigValue,
  unsetConfigValue,
} from '../config/index.ts';
import { diagnostics, formatError } from '../diagnostics.ts';
import { sanitizeMetadata } from '../skills/sanitize.ts';
import { BOLD, CYAN, DIM, pc, RESET, YELLOW } from '../ui/color.ts';
import { parseCliArgs, throwFirstError } from './args.ts';

const DISPLAY_KEYS = CONFIG_KEY_PATHS.filter((key) => key !== 'audit');
const KEY_COLUMN_WIDTH = Math.max(...DISPLAY_KEYS.map((key) => key.length));

const VALID_SUBCOMMANDS = new Set([
  'list',
  'ls',
  'get',
  'set',
  'unset',
  'rm',
  'delete',
  'edit',
  'path',
  'init',
  'validate',
  'check',
]);

const ORIGIN_BADGES: Record<string, string> = {
  local: `${CYAN}local${RESET}`,
  global: pc.green('global'),
  env: `${YELLOW}env${RESET}`,
  file: `${CYAN}file${RESET}`,
};

const CONFIG_CLI_OPTIONS = {
  local: { type: 'boolean', short: 'l' },
  global: { type: 'boolean', short: 'g' },
  json: { type: 'boolean' },
  force: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const;

function showConfigHelp(): void {
  console.log(`
${BOLD}Usage:${RESET} skills config [subcommand] [options]

${BOLD}Description:${RESET}
  View, edit, and validate skills CLI YAML configuration.
  Write commands target local (${CYAN}./skills.config.yaml${RESET}) by default; pass ${CYAN}-g, --global${RESET}
  to target global config (${CYAN}~/.config/skills/config.yaml${RESET}), mirroring ${CYAN}git config${RESET}.

${BOLD}Subcommands:${RESET}
  list (default)            Show effective merged config with source origin
  get <key>                 Print a single config value (dot-notation, e.g. agents.default)
  set <key> <value...>      Set a config key (preserves YAML comments)
  unset <key>               Remove a config key (preserves YAML comments)
  edit                      Open config in $VISUAL / $EDITOR and validate on close
  path                      Print resolved config file path(s)
  init                      Create a commented starter config file
  validate                  Validate config file(s) strictly (exits 1 on any warning or error)

${BOLD}Options:${RESET}
  -l, --local               Target local project config (./skills.config.yaml)
  -g, --global              Target global user config (~/.config/skills/config.yaml)
  --json                    Output as JSON (for list / get / path / validate)
  --force                   Overwrite existing file (for init)
  -h, --help                Show this help message

${BOLD}Keys:${RESET}
  scope                     'project' | 'global' (global only)
  telemetry                 true | false (global only)
  mode                      'auto' | 'symlink' | 'copy'
  lockfile                  true | false
  gitignore                 'auto' | 'always' | false (true aliases 'auto')
  audit                     true | false (global only)
  audit.enabled             true | false (global only)
  audit.exclude             <owner/repo | owner/repo@skill>... (global only)
  fullDepth                 true | false
  includeInternal           true | false
  duplicates                'first' | 'error'
  symlinks                  'follow' | 'reject'
  agents.include            <agent>...
  agents.exclude            <agent>...
  agents.default            <agent>...

${BOLD}Examples:${RESET}
  ${DIM}$${RESET} skills config
  ${DIM}$${RESET} skills config set mode copy
  ${DIM}$${RESET} skills config set -g scope global
  ${DIM}$${RESET} skills config set agents.default claude-code codex
  ${DIM}$${RESET} skills config set audit.exclude acme-org/internal-skills
  ${DIM}$${RESET} skills config get agents.default
  ${DIM}$${RESET} skills config edit
  ${DIM}$${RESET} skills config validate
`);
}

function formatDisplayValue(value: unknown): string {
  if (value === undefined) return `${DIM}(unset)${RESET}`;
  if (Array.isArray(value)) {
    return value.length === 0
      ? `${DIM}[]${RESET}`
      : value.map((item) => sanitizeMetadata(String(item))).join(', ');
  }
  if (typeof value === 'object' && value !== null) {
    return sanitizeMetadata(JSON.stringify(value));
  }
  return sanitizeMetadata(String(value));
}

function canonicalConfigPath(scope: 'local' | 'global', cwd: string): string {
  return scope === 'global' ? getGlobalConfigPath() : getLocalConfigPath(cwd);
}

function resolveWritePath(scope: 'local' | 'global', cwd: string): string {
  const canonicalPath = canonicalConfigPath(scope, cwd);
  return discoverConfigFile(canonicalPath)?.path ?? canonicalPath;
}

function printJson(value: unknown, pretty = true): void {
  console.log(JSON.stringify(value, null, pretty ? 2 : undefined));
}

async function validateScopes(
  scopes: Array<'local' | 'global'>,
  cwd: string,
  jsonOutput?: true
): Promise<void> {
  const issues: Array<{ scope: string; path: string; code: string; message: string }> = [];
  const checked: string[] = [];

  for (const scope of scopes) {
    const discovered = discoverConfigFile(canonicalConfigPath(scope, cwd));
    if (!discovered) continue;
    checked.push(discovered.path);

    const recordIssue = (path: string, diag: { code: string; message: string }) => {
      issues.push({ scope, path, code: diag.code, message: diag.message });
    };

    if (discovered.warning) {
      recordIssue(discovered.path, discovered.warning);
    }

    try {
      const parsed = await readConfigFile(discovered.path, scope, cwd);
      for (const warning of parsed.warnings) {
        recordIssue(discovered.path, warning);
      }
    } catch (error) {
      if (diagnostics.is(error)) {
        recordIssue(discovered.path, error);
      } else {
        throw error;
      }
    }
  }

  if (jsonOutput) {
    printJson({ valid: issues.length === 0, checked, issues });
  } else if (checked.length === 0) {
    console.log(`${DIM}No config files found to validate.${RESET}`);
  } else if (issues.length === 0) {
    console.log(`${pc.green('Valid')} (${checked.join(', ')})`);
  } else {
    for (const issue of issues) {
      console.error(`${YELLOW}${issue.code}${RESET}: ${issue.message}`);
    }
  }

  if (issues.length > 0) {
    process.exitCode = 1;
  }
}

export async function runConfig(args: string[], cwd: string = process.cwd()): Promise<void> {
  const { values: flags, positionals, errors } = parseCliArgs(args, CONFIG_CLI_OPTIONS);
  if (flags.help) {
    showConfigHelp();
    return;
  }
  throwFirstError(errors);

  const [subcommand, ...rest] = positionals;
  if (subcommand && !VALID_SUBCOMMANDS.has(subcommand)) {
    throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
      option: `config ${subcommand}`,
      expected: `one of: list, get, set, unset, edit, path, init, validate (or a valid key with get/set: ${CONFIG_KEY_PATHS.join(', ')})`,
    });
  }
  if (
    (subcommand === 'get' ||
      subcommand === 'unset' ||
      subcommand === 'rm' ||
      subcommand === 'delete') &&
    !rest[0]
  ) {
    throw diagnostics.SKILLS_OPTION_REQUIRES_VALUE({
      option: `config ${subcommand === 'get' ? 'get' : 'unset'}`,
      value: 'a key name',
    });
  }
  if (subcommand === 'set' && !rest[0]) {
    throw diagnostics.SKILLS_OPTION_REQUIRES_VALUE({
      option: 'config set',
      value: '<key> <value>',
    });
  }
  if (subcommand === 'get') {
    assertValidConfigKey(rest[0]!);
  }
  if (flags.local && flags.global) {
    throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
      option: '--local / --global',
      expected: 'only one of --local or --global',
    });
  }

  const scope: 'local' | 'global' = flags.global ? 'global' : 'local';
  const isScoped = Boolean(flags.local || flags.global);
  const canonicalPath = canonicalConfigPath(scope, cwd);
  const targetWritePath = resolveWritePath(scope, cwd);
  const loadEffective = () => loadConfigLayers({ cwd, ...(flags.json && { onWarning: () => {} }) });
  const discovered = isScoped ? discoverConfigFile(canonicalPath) : null;

  if (subcommand === 'validate' || subcommand === 'check') {
    await validateScopes(isScoped ? [scope] : ['local', 'global'], cwd, flags.json);
    return;
  }

  if (!subcommand || subcommand === 'list' || subcommand === 'ls') {
    if (isScoped) {
      if (!discovered) {
        if (flags.json) {
          printJson({ scope, path: canonicalPath, exists: false, config: {} });
        } else {
          console.log(`${DIM}No ${scope} config file found at ${canonicalPath}${RESET}`);
        }
        return;
      }
      if (discovered.warning && !flags.json) {
        console.warn(formatError(discovered.warning));
      }
      const parsed = await readConfigFile(discovered.path, scope, cwd);
      if (flags.json) {
        printJson({ scope, path: parsed.path, exists: true, config: parsed.config });
        return;
      }
      for (const warning of parsed.warnings) {
        console.warn(formatError(warning));
      }
      console.log(`${BOLD}${scope} config${RESET} ${DIM}(${parsed.path})${RESET}`);
      const rows = DISPLAY_KEYS.map(
        (key) => [key, getRawConfigValue(parsed.config, key)] as const
      ).filter(([, value]) => value !== undefined);

      if (rows.length === 0) {
        console.log(`  ${DIM}(empty)${RESET}`);
      } else {
        for (const [key, value] of rows) {
          console.log(`  ${key.padEnd(KEY_COLUMN_WIDTH)}  ${formatDisplayValue(value)}`);
        }
      }
      return;
    }

    const { sources, config, origins } = await loadEffective();
    if (flags.json) {
      printJson({
        sources,
        config,
        effective: Object.fromEntries(
          DISPLAY_KEYS.map((key) => [
            key,
            {
              value: getEffectiveConfigValue(config, key),
              source: origins[key] ?? 'default',
            },
          ])
        ),
      });
      return;
    }

    const sourceList = (['file', 'local', 'global'] as const)
      .filter((layer) => sources[layer])
      .map((layer) => `${layer}: ${sources[layer]}`);
    console.log(
      `${BOLD}Effective config${RESET} ${DIM}(${sourceList.length > 0 ? sourceList.join(', ') : 'defaults'})${RESET}`
    );
    for (const key of DISPLAY_KEYS) {
      const value = formatDisplayValue(getEffectiveConfigValue(config, key));
      const badge = ORIGIN_BADGES[origins[key] ?? 'default'] ?? `${DIM}default${RESET}`;
      console.log(
        `  ${key.padEnd(KEY_COLUMN_WIDTH)}  ${value}  ${DIM}[${RESET}${badge}${DIM}]${RESET}`
      );
    }
    return;
  }

  if (subcommand === 'get') {
    const key = rest[0]!;
    if (isScoped) {
      const value = discovered
        ? getRawConfigValue((await readConfigFile(discovered.path, scope, cwd)).config, key)
        : undefined;
      if (flags.json) {
        printJson({ key, value: value ?? null, source: value !== undefined ? scope : null }, false);
        return;
      }
      if (value === undefined) {
        process.exitCode = 1;
        return;
      }
      console.log(
        Array.isArray(value)
          ? value.join('\n')
          : typeof value === 'object'
            ? JSON.stringify(value)
            : String(value)
      );
      return;
    }

    const { config, origins } = await loadEffective();
    const value = getEffectiveConfigValue(config, key);
    if (flags.json) {
      printJson({ key, value, source: origins[key] ?? 'default' }, false);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        console.log(item);
      }
    } else {
      console.log(
        typeof value === 'object' && value !== null ? JSON.stringify(value, null, 2) : String(value)
      );
    }
    return;
  }

  if (subcommand === 'path') {
    if (isScoped) {
      if (flags.json) {
        printJson({ path: targetWritePath, exists: existsSync(targetWritePath) }, false);
      } else {
        console.log(targetWritePath);
      }
      return;
    }
    const localPath = resolveWritePath('local', cwd);
    const globalPath = resolveWritePath('global', cwd);
    if (flags.json) {
      printJson({
        local: { path: localPath, exists: existsSync(localPath) },
        global: { path: globalPath, exists: existsSync(globalPath) },
      });
      return;
    }
    for (const [label, filePath] of [
      ['local: ', localPath],
      ['global:', globalPath],
    ] as const) {
      const status = existsSync(filePath) ? pc.green('(exists)') : `${DIM}(not created)${RESET}`;
      console.log(`${label} ${filePath} ${status}`);
    }
    return;
  }

  if (subcommand === 'set') {
    const key = rest[0]!;
    const setValue = await setConfigValue(targetWritePath, key, rest.slice(1), { scope });
    console.log(
      `${pc.green('Set')} ${BOLD}${key}${RESET} = ${formatDisplayValue(setValue)} ${DIM}(${targetWritePath})${RESET}`
    );
    return;
  }

  if (subcommand === 'unset' || subcommand === 'rm' || subcommand === 'delete') {
    const key = rest[0]!;
    const removed = await unsetConfigValue(targetWritePath, key, scope);
    console.log(
      removed
        ? `${pc.green('Unset')} ${BOLD}${key}${RESET} ${DIM}(${targetWritePath})${RESET}`
        : `${DIM}${key} is not set in ${targetWritePath}${RESET}`
    );
    return;
  }

  if (subcommand === 'init') {
    await initConfigFile(canonicalPath, { scope, force: flags.force });
    console.log(`${pc.green('Created')} ${scope} config at ${CYAN}${canonicalPath}${RESET}`);
    return;
  }

  // `edit`: ensure the file exists, open it in the user's editor, then validate.
  if (!existsSync(targetWritePath)) {
    await initConfigFile(targetWritePath, { scope });
  }
  const editor =
    process.env.VISUAL?.trim() ||
    process.env.EDITOR?.trim() ||
    (process.platform === 'win32' ? 'notepad' : 'vi');
  const [editorCmd, ...editorArgs] = editor.split(/\s+/);
  const result = spawnSync(editorCmd!, [...editorArgs, targetWritePath], { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status) {
    process.exitCode = result.status;
    return;
  }
  await validateScopes([scope], cwd);
}
