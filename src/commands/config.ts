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
import { sanitizeMetadata, stripTerminalEscapes } from '../skills/sanitize.ts';
import { BOLD, CYAN, DIM, pc, RESET, YELLOW } from '../ui/color.ts';
import { parseCliArgs, throwFirstError } from './args.ts';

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
  exclude                   <skill | glob>...
  duplicates                'first' | 'error'
  symlinks                  'follow' | 'reject'
  git.submodules            'same-host' | 'all' (global only)
  git.minimumAge            Whole minutes, enables verification when positive (global only)
  git.verifiedOnly          Require GitHub-verified commits (global only)
  agents.include            <agent>...
  agents.exclude            <agent>...
  agents.default            <agent>...
  wellKnown.maxIndexSize    <size> (e.g. '8MiB', '512KiB', or bytes; max 64MiB)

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
      : value.map((v) => sanitizeMetadata(String(v))).join(', ');
  }
  if (typeof value === 'object' && value !== null) {
    return sanitizeMetadata(JSON.stringify(value));
  }
  return sanitizeMetadata(String(value));
}

function formatOriginBadge(origin: string): string {
  switch (origin) {
    case 'local':
      return `${CYAN}local${RESET}`;
    case 'global':
      return pc.green('global');
    case 'env':
      return `${YELLOW}env${RESET}`;
    case 'file':
      return `${CYAN}file${RESET}`;
    default:
      return `${DIM}default${RESET}`;
  }
}

function resolveTargetScope(values: { local?: true; global?: true }): 'local' | 'global' {
  if (values.local && values.global) {
    throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
      option: '--local / --global',
      expected: 'only one of --local or --global',
    });
  }
  return values.global ? 'global' : 'local';
}

function resolveTargetWritePath(scope: 'local' | 'global', cwd: string): string {
  const canonical = scope === 'global' ? getGlobalConfigPath() : getLocalConfigPath(cwd);
  // Edit existing `.yml` in place instead of creating a duplicate `.yaml`.
  const discovered = discoverConfigFile(canonical);
  return discovered?.path ?? canonical;
}

const DISPLAY_KEYS = [
  'scope',
  'telemetry',
  'mode',
  'lockfile',
  'gitignore',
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

async function handleList(options: {
  local?: true;
  global?: true;
  json?: true;
  cwd: string;
}): Promise<void> {
  if (options.local && options.global) {
    throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
      option: '--local / --global',
      expected: 'only one of --local or --global',
    });
  }

  if (options.local || options.global) {
    const scope = options.global ? 'global' : 'local';
    const canonical = scope === 'global' ? getGlobalConfigPath() : getLocalConfigPath(options.cwd);
    const discovered = discoverConfigFile(canonical);
    if (!discovered) {
      if (options.json) {
        console.log(JSON.stringify({ scope, path: canonical, exists: false, config: {} }, null, 2));
      } else {
        console.log(`${DIM}No ${scope} config file found at ${canonical}${RESET}`);
      }
      return;
    }
    if (discovered.warning && !options.json) {
      console.warn(formatError(discovered.warning));
    }
    const parsed = await readConfigFile(discovered.path, scope, options.cwd);
    if (!options.json) {
      for (const warning of parsed.warnings) console.warn(formatError(warning));
    }
    if (options.json) {
      console.log(
        JSON.stringify({ scope, path: parsed.path, exists: true, config: parsed.config }, null, 2)
      );
      return;
    }
    console.log(`${BOLD}${scope} config${RESET} ${DIM}(${parsed.path})${RESET}`);
    let shown = 0;
    const width = Math.max(...DISPLAY_KEYS.map((k) => k.length));
    for (const key of DISPLAY_KEYS) {
      const value = getRawConfigValue(parsed.config, key);
      if (value === undefined) continue;
      shown++;
      console.log(`  ${key.padEnd(width)}  ${formatDisplayValue(value)}`);
    }
    if (shown === 0) {
      console.log(`  ${DIM}(empty)${RESET}`);
    }
    return;
  }

  const loaded = await loadConfigLayers({
    cwd: options.cwd,
    ...(options.json ? { onWarning: () => {} } : {}),
  });

  if (options.json) {
    const effective = Object.fromEntries(
      DISPLAY_KEYS.map((key) => [
        key,
        {
          value: getEffectiveConfigValue(loaded.config, key),
          source: loaded.origins[key] ?? 'default',
        },
      ])
    );
    console.log(
      JSON.stringify(
        {
          sources: loaded.sources,
          config: loaded.config,
          effective,
        },
        null,
        2
      )
    );
    return;
  }

  const sourceList = [
    loaded.sources.file ? `file: ${loaded.sources.file}` : null,
    loaded.sources.local ? `local: ${loaded.sources.local}` : null,
    loaded.sources.global ? `global: ${loaded.sources.global}` : null,
  ].filter(Boolean);

  console.log(`${BOLD}Effective config${RESET}`);
  if (sourceList.length > 0) {
    for (const sourceEntry of sourceList) {
      console.log(`  ${DIM}${sourceEntry}${RESET}`);
    }
  } else {
    console.log(`  ${DIM}(defaults)${RESET}`);
  }
  console.log();

  const rows = DISPLAY_KEYS.map((key) => {
    const value = getEffectiveConfigValue(loaded.config, key);
    const origin = loaded.origins[key] ?? 'default';
    const displayValue = formatDisplayValue(value);
    const plainValueLen = stripTerminalEscapes(displayValue).length;
    return { key, origin, displayValue, plainValueLen };
  });
  const keyWidth = Math.max(...rows.map((r) => r.key.length));
  const valueWidth = Math.min(Math.max(...rows.map((r) => r.plainValueLen)), 32);

  for (const { key, origin, displayValue, plainValueLen } of rows) {
    const isDefault = origin === 'default';
    const keyCol = isDefault
      ? `${DIM}${key.padEnd(keyWidth)}${RESET}`
      : `${BOLD}${key.padEnd(keyWidth)}${RESET}`;
    const valuePad = ' '.repeat(Math.max(2, valueWidth - plainValueLen + 2));
    const valueCol = isDefault
      ? `${DIM}${stripTerminalEscapes(displayValue)}${RESET}`
      : displayValue;
    console.log(`  ${keyCol}  ${valueCol}${valuePad}${formatOriginBadge(origin)}`);
  }
}

async function handleGet(
  key: string | undefined,
  options: { local?: true; global?: true; json?: true; cwd: string }
): Promise<void> {
  if (!key) {
    throw diagnostics.SKILLS_OPTION_REQUIRES_VALUE({ option: 'config get', value: 'a key name' });
  }
  assertValidConfigKey(key);
  if (options.local && options.global) {
    throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
      option: '--local / --global',
      expected: 'only one of --local or --global',
    });
  }

  if (options.local || options.global) {
    const scope = options.global ? 'global' : 'local';
    const canonical = scope === 'global' ? getGlobalConfigPath() : getLocalConfigPath(options.cwd);
    const discovered = discoverConfigFile(canonical);
    const parsed = discovered ? await readConfigFile(discovered.path, scope, options.cwd) : null;
    const value = parsed ? getRawConfigValue(parsed.config, key) : undefined;
    if (options.json) {
      console.log(
        JSON.stringify({ key, value: value ?? null, source: value !== undefined ? scope : null })
      );
    } else if (value !== undefined) {
      console.log(
        Array.isArray(value)
          ? value.map((item) => sanitizeMetadata(String(item))).join('\n')
          : typeof value === 'object' && value !== null
            ? sanitizeMetadata(JSON.stringify(value))
            : sanitizeMetadata(String(value))
      );
    } else {
      process.exitCode = 1;
    }
    return;
  }

  const loaded = await loadConfigLayers({
    cwd: options.cwd,
    ...(options.json ? { onWarning: () => {} } : {}),
  });
  const value = getEffectiveConfigValue(loaded.config, key);
  const source = loaded.origins[key] ?? 'default';
  if (options.json) {
    console.log(JSON.stringify({ key, value, source }));
  } else if (Array.isArray(value)) {
    for (const item of value) console.log(sanitizeMetadata(String(item)));
  } else if (typeof value === 'object' && value !== null) {
    console.log(stripTerminalEscapes(JSON.stringify(value, null, 2)));
  } else {
    console.log(sanitizeMetadata(String(value)));
  }
}

async function handleSet(
  positionals: string[],
  options: { local?: true; global?: true; cwd: string }
): Promise<void> {
  const [key, ...rawValues] = positionals;
  if (!key) {
    throw diagnostics.SKILLS_OPTION_REQUIRES_VALUE({
      option: 'config set',
      value: '<key> <value>',
    });
  }
  const scope = resolveTargetScope(options);
  const targetPath = resolveTargetWritePath(scope, options.cwd);
  const value = await setConfigValue(targetPath, key, rawValues, { scope });
  console.log(
    `${pc.green('Set')} ${BOLD}${key}${RESET} = ${formatDisplayValue(value)} ${DIM}(${targetPath})${RESET}`
  );
  if (key === 'git.minimumAge' || key === 'git.verifiedOnly') {
    const { config } = await readConfigFile(targetPath, scope, options.cwd);
    if (config.git?.minimumAge) {
      if (config.git.verifiedOnly === false) {
        console.warn(formatError(diagnostics.SKILLS_UNVERIFIED_COMMIT_AGE()));
      } else {
        console.log(
          'GitHub verification is required because commit dates can be backdated. Check with `skills config get git.verifiedOnly`.'
        );
      }
    }
  }
}

async function handleUnset(
  key: string | undefined,
  options: { local?: true; global?: true; cwd: string }
): Promise<void> {
  if (!key) {
    throw diagnostics.SKILLS_OPTION_REQUIRES_VALUE({
      option: 'config unset',
      value: 'a key name',
    });
  }
  const scope = resolveTargetScope(options);
  const targetPath = resolveTargetWritePath(scope, options.cwd);
  const removed = await unsetConfigValue(targetPath, key, scope);
  if (removed) {
    console.log(`${pc.green('Unset')} ${BOLD}${key}${RESET} ${DIM}(${targetPath})${RESET}`);
  } else {
    console.log(`${DIM}${key} is not set in ${targetPath}${RESET}`);
  }
}

async function handlePath(options: {
  local?: true;
  global?: true;
  json?: true;
  cwd: string;
}): Promise<void> {
  if (options.local && options.global) {
    throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
      option: '--local / --global',
      expected: 'only one of --local or --global',
    });
  }
  const localCanonical = getLocalConfigPath(options.cwd);
  const globalCanonical = getGlobalConfigPath();
  const localDiscovered = discoverConfigFile(localCanonical);
  const globalDiscovered = discoverConfigFile(globalCanonical);

  const localPath = localDiscovered?.path ?? localCanonical;
  const globalPath = globalDiscovered?.path ?? globalCanonical;

  if (options.local) {
    if (options.json) {
      console.log(JSON.stringify({ path: localPath, exists: existsSync(localPath) }));
    } else {
      console.log(localPath);
    }
    return;
  }
  if (options.global) {
    if (options.json) {
      console.log(JSON.stringify({ path: globalPath, exists: existsSync(globalPath) }));
    } else {
      console.log(globalPath);
    }
    return;
  }

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          local: { path: localPath, exists: existsSync(localPath) },
          global: { path: globalPath, exists: existsSync(globalPath) },
        },
        null,
        2
      )
    );
    return;
  }

  console.log(
    `local:  ${localPath} ${existsSync(localPath) ? pc.green('(exists)') : `${DIM}(not created)${RESET}`}`
  );
  console.log(
    `global: ${globalPath} ${existsSync(globalPath) ? pc.green('(exists)') : `${DIM}(not created)${RESET}`}`
  );
}

async function handleInit(options: {
  local?: true;
  global?: true;
  force?: true;
  cwd: string;
}): Promise<void> {
  const scope = resolveTargetScope(options);
  const targetPath = resolveTargetWritePath(scope, options.cwd);
  await initConfigFile(targetPath, { scope, force: options.force });
  console.log(`${pc.green('Created')} ${scope} config at ${CYAN}${targetPath}${RESET}`);
}

async function handleValidate(options: {
  local?: true;
  global?: true;
  json?: true;
  cwd: string;
}): Promise<void> {
  if (options.local && options.global) {
    throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
      option: '--local / --global',
      expected: 'only one of --local or --global',
    });
  }

  const targets: Array<{ scope: 'local' | 'global'; canonical: string }> = [];
  if (options.local) {
    targets.push({ scope: 'local', canonical: getLocalConfigPath(options.cwd) });
  } else if (options.global) {
    targets.push({ scope: 'global', canonical: getGlobalConfigPath() });
  } else {
    targets.push({ scope: 'local', canonical: getLocalConfigPath(options.cwd) });
    targets.push({ scope: 'global', canonical: getGlobalConfigPath() });
  }

  const issues: Array<{ scope: string; path: string; code: string; message: string }> = [];
  const checked: string[] = [];

  for (const target of targets) {
    const discovered = discoverConfigFile(target.canonical);
    if (!discovered) continue;
    checked.push(discovered.path);
    if (discovered.warning) {
      issues.push({
        scope: target.scope,
        path: discovered.path,
        code: discovered.warning.code,
        message: discovered.warning.message,
      });
    }
    try {
      const parsed = await readConfigFile(discovered.path, target.scope, options.cwd);
      for (const warning of parsed.warnings) {
        issues.push({
          scope: target.scope,
          path: parsed.path,
          code: warning.code,
          message: warning.message,
        });
      }
    } catch (error) {
      if (diagnostics.is(error)) {
        issues.push({
          scope: target.scope,
          path: discovered.path,
          code: error.code,
          message: error.message,
        });
      } else {
        throw error;
      }
    }
  }

  if (options.json) {
    console.log(JSON.stringify({ valid: issues.length === 0, checked, issues }, null, 2));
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

async function handleEdit(options: { local?: true; global?: true; cwd: string }): Promise<void> {
  const scope = resolveTargetScope(options);
  const targetPath = resolveTargetWritePath(scope, options.cwd);

  if (!existsSync(targetPath)) {
    await initConfigFile(targetPath, { scope });
  }

  const editor =
    process.env.VISUAL?.trim() ||
    process.env.EDITOR?.trim() ||
    (process.platform === 'win32' ? 'notepad' : 'vi');

  // Run through the shell like git does, so quoted editor paths and Windows `.cmd` launchers work.
  // Pass targetPath out-of-band (argv on POSIX, env var on Windows) so shell metacharacters or %VAR% in paths are never expanded.
  const result =
    process.platform === 'win32'
      ? spawnSync(`${editor} "%SKILLS_CONFIG_EDIT_PATH%"`, {
          stdio: 'inherit',
          shell: true,
          env: { ...process.env, SKILLS_CONFIG_EDIT_PATH: targetPath },
        })
      : spawnSync('sh', ['-c', `${editor} "$@"`, editor, targetPath], { stdio: 'inherit' });
  if (result.error) {
    throw result.error;
  }
  if (result.status && result.status !== 0) {
    process.exitCode = result.status;
    return;
  }

  await handleValidate({
    cwd: options.cwd,
    ...(scope === 'global' ? { global: true } : { local: true }),
  });
}

const CONFIG_OPTIONS = {
  local: { type: 'boolean', short: 'l' },
  global: { type: 'boolean', short: 'g' },
  json: { type: 'boolean' },
  force: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const;

export async function runConfig(args: string[], cwd: string = process.cwd()): Promise<void> {
  const { values, positionals, errors } = parseCliArgs(args, CONFIG_OPTIONS);
  if (values.help) {
    showConfigHelp();
    return;
  }
  throwFirstError(errors);

  const [subcommand, ...rest] = positionals;

  switch (subcommand) {
    case undefined:
    case 'list':
    case 'ls':
      await handleList({ local: values.local, global: values.global, json: values.json, cwd });
      return;
    case 'get':
      await handleGet(rest[0], {
        local: values.local,
        global: values.global,
        json: values.json,
        cwd,
      });
      return;
    case 'set':
      await handleSet(rest, { local: values.local, global: values.global, cwd });
      return;
    case 'unset':
    case 'rm':
    case 'delete':
      await handleUnset(rest[0], { local: values.local, global: values.global, cwd });
      return;
    case 'edit':
      await handleEdit({ local: values.local, global: values.global, cwd });
      return;
    case 'path':
      await handlePath({ local: values.local, global: values.global, json: values.json, cwd });
      return;
    case 'init':
      await handleInit({ local: values.local, global: values.global, force: values.force, cwd });
      return;
    case 'validate':
    case 'check':
      await handleValidate({
        local: values.local,
        global: values.global,
        json: values.json,
        cwd,
      });
      return;
    default:
      throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
        option: `config ${subcommand}`,
        expected:
          'one of: list, get, set, unset, edit, path, init, validate' +
          ` (or a valid key with get/set: ${CONFIG_KEY_PATHS.join(', ')})`,
      });
  }
}
