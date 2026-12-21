#!/usr/bin/env node

import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { BOLD, DIM, GRAYS, RESET, TEXT } from './ui/color.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));

function getVersion(): string {
  try {
    const pkgPath = join(__dirname, '..', 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'));
    return pkg.version;
  } catch {
    return '0.0.0';
  }
}

let flushTelemetryFn: (() => Promise<void>) | undefined;
let cleanupKeybindings: (() => void) | undefined;

async function ensureTelemetry(): Promise<void> {
  if (flushTelemetryFn) return;
  const telemetry = await import('./utils/telemetry.ts');
  telemetry.setVersion(getVersion());
  flushTelemetryFn = telemetry.flushTelemetry;
}

const LOGO_LINES = [
  '███████╗██╗  ██╗██╗██╗     ██╗     ███████╗',
  '██╔════╝██║ ██╔╝██║██║     ██║     ██╔════╝',
  '███████╗█████╔╝ ██║██║     ██║     ███████╗',
  '╚════██║██╔═██╗ ██║██║     ██║     ╚════██║',
  '███████║██║  ██╗██║███████╗███████╗███████║',
  '╚══════╝╚═╝  ╚═╝╚═╝╚══════╝╚══════╝╚══════╝',
];

function showLogo(): void {
  console.log();
  LOGO_LINES.forEach((line, i) => {
    console.log(`${GRAYS[i]}${line}${RESET}`);
  });
}

function showBanner(): void {
  showLogo();
  console.log();
  console.log(`${DIM}The open agent skills ecosystem${RESET}`);
  console.log();
  console.log(
    `  ${DIM}$${RESET} ${TEXT}npx skills add ${DIM}<package>${RESET}        ${DIM}Add a new skill${RESET}`
  );
  console.log(
    `  ${DIM}$${RESET} ${TEXT}npx skills use ${DIM}<package>@<skill>${RESET} ${DIM}Use a skill without installing${RESET}`
  );
  console.log(
    `  ${DIM}$${RESET} ${TEXT}npx skills remove${RESET}               ${DIM}Remove installed skills${RESET}`
  );
  console.log(
    `  ${DIM}$${RESET} ${TEXT}npx skills list${RESET}                 ${DIM}List installed skills${RESET}`
  );
  console.log(
    `  ${DIM}$${RESET} ${TEXT}npx skills find ${DIM}[query]${RESET}         ${DIM}Search for skills${RESET}`
  );
  console.log();
  console.log(
    `  ${DIM}$${RESET} ${TEXT}npx skills update${RESET}               ${DIM}Update installed skills${RESET}`
  );
  console.log(
    `  ${DIM}$${RESET} ${TEXT}npx skills migrate${RESET}              ${DIM}Migrate legacy agent skills to .agents/skills${RESET}`
  );
  console.log();
  console.log(
    `  ${DIM}$${RESET} ${TEXT}npx skills install${RESET}              ${DIM}Restore from skills-lock.json${RESET}`
  );
  console.log(
    `  ${DIM}$${RESET} ${TEXT}npx skills init ${DIM}[name]${RESET}          ${DIM}Create a new skill${RESET}`
  );
  console.log(
    `  ${DIM}$${RESET} ${TEXT}npx skills sync${RESET}                 ${DIM}Sync skills from node_modules${RESET}`
  );
  console.log(
    `  ${DIM}$${RESET} ${TEXT}npx skills config${RESET}               ${DIM}View and edit YAML configuration${RESET}`
  );
  console.log();
  console.log(`${DIM}try:${RESET} npx skills add vercel-labs/agent-skills`);
  console.log();
  console.log(`Discover more skills at ${TEXT}https://skills.sh/${RESET}`);
  console.log();
}

function showHelp(): void {
  const examples: Array<[command: string, description?: string]> = [
    ['skills add vercel-labs/agent-skills'],
    ['skills use vercel-labs/agent-skills@vercel-optimize | claude'],
    ['skills use vercel-labs/agent-skills --skill vercel-optimize --agent claude-code'],
    ['skills add vercel-labs/agent-skills -g'],
    ['skills add vercel-labs/agent-skills --agent claude-code cursor'],
    ['skills add vercel-labs/agent-skills --skill pr-review commit'],
    ['skills add vercel-labs/agent-skills --json -y', 'JSON output'],
    ['skills remove', 'interactive remove'],
    ['skills remove web-design', 'remove by name'],
    ['skills rm --global frontend-design'],
    ['skills list', 'list project skills'],
    ['skills ls -g', 'list global skills'],
    ['skills ls -a claude-code', 'filter by agent'],
    ['skills ls --json', 'JSON output'],
    ['skills find', 'interactive search'],
    ['skills find typescript', 'search by keyword'],
    ['skills find react --owner vercel', 'search within an owner'],
    ['skills update'],
    ['skills update my-skill', 'update a single skill'],
    ['skills update -g', 'update global skills only'],
    ['skills migrate --dry-run', 'preview legacy skill migration'],
    ['skills migrate -g -y', 'migrate global legacy skills'],
    ['skills install', 'restore from skills-lock.json'],
    ['skills init my-skill'],
    ['skills sync', 'sync from node_modules'],
    ['skills sync -y', 'sync without prompts'],
    ['skills config', 'show effective configuration'],
    ['skills config set -g scope global', 'set global default scope'],
  ];
  const exampleWidth = Math.max(
    ...examples.filter(([, description]) => description).map(([command]) => command.length)
  );
  const formattedExamples = examples
    .map(([command, description]) => {
      const comment = description
        ? `${' '.repeat(exampleWidth - command.length + 2)}${DIM}# ${description}${RESET}`
        : '';
      return `  ${DIM}$${RESET} ${command}${comment}`;
    })
    .join('\n');
  console.log(`
${BOLD}Usage:${RESET} skills <command> [options]

${BOLD}Manage Skills:${RESET}
  add <package>        Add a skill package (alias: a)
                       e.g. vercel-labs/agent-skills
                            notion
                            https://notion.so/<skill-page>
                            https://github.com/vercel-labs/agent-skills
  use <package>@<skill>
                       Generate a prompt for using one skill without installing it
  remove [skills]      Remove installed skills
  list, ls             List installed skills
  find [query]         Search for skills interactively

${BOLD}Find Options:${RESET}
  --owner <owner>        Search only repositories from a GitHub owner

${BOLD}Updates:${RESET}
  update [skills...]   Update skills to latest versions (alias: upgrade)
  migrate              Copy legacy agent skills into .agents/skills

${BOLD}Migrate Options:${RESET}
  -g, --global           Migrate global skills into ~/.agents/skills
  --dry-run              Show planned copies and symlink cleanups without changing files
  -y, --yes              Skip confirmation prompts
  --all                  Include untracked legacy skills alongside locked skills
  --json                 Output results as JSON (machine-readable, no ANSI codes)

${BOLD}Update Options:${RESET}
  -g, --global           Update global skills only
  -p, --project          Update project skills only
  -y, --yes              Skip scope prompt (auto-detect: project if in a project, else global)
  --source <source>      Only check or update skills from this lock source
  --prune                Remove verified project skills deleted upstream
  --discover             Install new skills from tracked Git sources
  --bypass-audit         Skip skills.sh security audit checks
  --json                 Output update results as JSON (requires -y; not for check)

${BOLD}Project:${RESET}
  install              Restore skills from skills-lock.json (alias: i)
                       With a package, works like add
  init [name]          Initialize a skill (creates <name>/SKILL.md or ./SKILL.md)
  sync                 Sync skills from node_modules into agent directories
  config [subcommand]  View, edit, and validate local/global YAML configuration

${BOLD}Install Options:${RESET}
  -a, --agent <agents>   Link to these agents (default: last selected, else detected)
  --dry-run              Show what would be restored without installing anything
  --frozen-lockfile      Fail instead of changing skills-lock.json (default in CI)
  --no-frozen-lockfile   Allow skills-lock.json to change in CI
  --force                Reinstall skills that are already installed

${BOLD}Add Options:${RESET}
  -g, --global           Install skill globally (user-level) instead of project-level
  -p, --project          Install skill to the current project (overrides scope: global)
  -a, --agent <agents>   Specify agents to install to (use '*' for all agents)
  -s, --skill <skills>   Specify skill names or glob patterns (use '*' for all skills)
  -l, --list             List available skills in the repository without installing
  -y, --yes              Skip confirmation prompts
  --copy                 Copy files instead of symlinking to agent directories
  --symlink              Symlink to agent directories (overrides mode: copy)
  --rename <name>        Install the one selected skill under a new name
  --sha <sha>            Pin a full 40-character commit SHA (git sources only)
  --metadata <json>      Attach valid JSON to the install telemetry event
  --subagent <names>     Install to Eve subagents (use 'root' for the root agent)
  --all                  Shorthand for --skill '*' --agent '*' -y
  --exclude <skills>     Skip skill names or glob patterns
  --full-depth           Search all subdirectories even when a root SKILL.md exists
  --no-full-depth        Disable full-depth discovery (overrides fullDepth: true)
  --no-lockfile          Skip writing skills-lock.json or the global lock file
  --no-telemetry         Disable telemetry for this invocation
  --no-config            Ignore YAML config files
  --json                 Output results as JSON (machine-readable, no ANSI codes)
  -q, --quiet            Suppress informational output
  --audit                Run skills.sh security audit checks (overrides audit: false)
  --bypass-audit         Skip skills.sh security audit checks
  --gitignore            Add project-scoped installed skill paths to .gitignore
  --no-gitignore         Do not modify .gitignore (overrides gitignore: always)

${BOLD}Use Options:${RESET}
  -s, --skill <skill>    Specify the skill to use
  -a, --agent <agent>    Start one supported agent interactively
  --sha <sha>            Pin a full 40-character commit SHA (git sources only)
  --full-depth           Search all subdirectories even when a root SKILL.md exists
  --bypass-audit         Skip skills.sh security audit checks

${BOLD}Remove Options:${RESET}
  -g, --global           Remove from global scope
  -a, --agent <agents>   Remove from specific agents (omit to clean all agent links)
  -s, --skill <skills>   Specify skills to remove (use '*' for all skills)
  -y, --yes              Skip confirmation prompts
  -q, --quiet            Suppress informational output
  --json                 Output results as JSON (requires skill names or --all, and -y)
  --all                  Remove every installed skill (-y implied). Do not combine with named skills.
  
${BOLD}Sync Options:${RESET}
  -a, --agent <agents>   Specify agents to install to (use '*' for all agents)
  -y, --yes              Skip confirmation prompts
  --copy                 Copy skills instead of linking them to node_modules
  --dry-run              Show what would change without changing anything
  --no-cleanup           Keep skills whose package no longer ships them
  --no-remote            Skip git sources listed in package.json skills fields
  --frozen-lockfile      Fail instead of changing skills-lock.json (default in CI)
  --no-frozen-lockfile   Allow skills-lock.json to change in CI
  --gitignore [mode]     Manage .gitignore for synced skills: auto, always, never (default: auto)
  --no-gitignore         Do not modify .gitignore
  -r, --recursive        Also sync the dependencies of each workspace package
  --include <patterns>   Only sync matching packages (<pkg>) or skills (<pkg>#<skill>)
  --exclude <patterns>   Skip matching packages (<pkg>) or skills (<pkg>#<skill>)

${BOLD}List Options:${RESET}
  -g, --global           List global skills (default: project)
  -a, --agent <agents>   Filter by specific agents
  --json                 Output as JSON (machine-readable, no ANSI codes)

${BOLD}Options:${RESET}
  --help, -h        Show this help message
  --version, -v     Show version number

${BOLD}Examples:${RESET}
${formattedExamples}

Discover more skills at ${TEXT}https://skills.sh/${RESET}
`);
}

function showRemoveHelp(): void {
  console.log(`
${BOLD}Usage:${RESET} skills remove [skills...] [options]

${BOLD}Description:${RESET}
  Remove installed skills from agents. If no skill names are provided,
  an interactive selection menu will be shown.

${BOLD}Arguments:${RESET}
  skills            Optional skill names to remove (space-separated)

${BOLD}Options:${RESET}
  -g, --global       Remove from global scope (~/) instead of project scope
  -a, --agent        Remove from specific agents (omit to clean all agent links)
  -s, --skill        Specify skills to remove (use '*' for all skills)
  -y, --yes          Skip confirmation prompts
  -q, --quiet        Suppress informational output
  --json             Output results as JSON (requires skill names or --all, and -y)
  --all              Remove every installed skill (-y implied). Do not combine with named skills.

${BOLD}Examples:${RESET}
  ${DIM}$${RESET} skills remove                           ${DIM}# interactive selection${RESET}
  ${DIM}$${RESET} skills remove my-skill                   ${DIM}# remove specific skill${RESET}
  ${DIM}$${RESET} skills remove skill1 skill2 -y           ${DIM}# remove multiple skills${RESET}
  ${DIM}$${RESET} skills remove --global my-skill          ${DIM}# remove from global scope${RESET}
  ${DIM}$${RESET} skills rm --agent claude-code my-skill   ${DIM}# remove from specific agent${RESET}
  ${DIM}$${RESET} skills remove --all                      ${DIM}# remove all skills${RESET}
  ${DIM}$${RESET} skills remove --skill '*' -a cursor      ${DIM}# remove all skills from cursor${RESET}

Discover more skills at ${TEXT}https://skills.sh/${RESET}
`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);

  if (args.length === 0) {
    const { isRunningInAgent } = await import('./agents/detect.ts');
    if (!(await isRunningInAgent())) {
      showBanner();
    }
    return;
  }

  const command = args[0]!;
  const restArgs = args.slice(1);

  if (command === '--version' || command === '-v') {
    console.log(getVersion());
    return;
  }

  if (command === '--help' || command === '-h') {
    showHelp();
    return;
  }

  // Short-circuit --help/-h before dispatch so handlers never run side effects.
  if (restArgs.includes('--help') || restArgs.includes('-h')) {
    if (command === 'remove' || command === 'rm' || command === 'r') {
      showRemoveHelp();
    } else if (command === 'config') {
      const { runConfig } = await import('./commands/config.ts');
      await runConfig(['--help']);
    } else {
      showHelp();
    }
    return;
  }

  if (command === 'list' || command === 'ls') {
    const [{ runList }, { loadCliConfig }] = await Promise.all([
      import('./commands/list.ts'),
      import('./config/cli.ts'),
    ]);
    const { config } = await loadCliConfig(restArgs);
    await runList(restArgs, config);
    return;
  }

  if (command === 'config') {
    const { runConfig } = await import('./commands/config.ts');
    await runConfig(restArgs);
    return;
  }

  const [{ isRunningInAgent }, { withGitHubRepoInfoCache }] = await Promise.all([
    import('./agents/detect.ts'),
    import('./sources/parser.ts'),
    ensureTelemetry(),
    process.stdin.isTTY
      ? import('./ui/prompts.ts').then(({ configurePromptKeybindings }) => {
          cleanupKeybindings = configurePromptKeybindings();
        })
      : undefined,
  ]);
  const inAgent = await isRunningInAgent();

  await withGitHubRepoInfoCache(() => runCommand(command, restArgs, inAgent));
}

async function runCommand(command: string, restArgs: string[], inAgent: boolean): Promise<void> {
  switch (command) {
    case 'find':
    case 'search':
    case 'f':
    case 's': {
      const [{ runFind, parseFindOptions }, { loadCliConfig }] = await Promise.all([
        import('./commands/find.ts'),
        import('./config/cli.ts'),
      ]);
      const parsedFind = parseFindOptions(restArgs);
      const loaded = parsedFind.errors.length === 0 ? await loadCliConfig(restArgs) : undefined;
      if (loaded && !inAgent) {
        showLogo();
        console.log();
      }
      await runFind(restArgs, parsedFind, loaded?.config);
      break;
    }
    case 'init': {
      const { runInit, parseInitOptions } = await import('./commands/init.ts');
      const initOptions = parseInitOptions(restArgs);
      if (!inAgent) showLogo();
      console.log();
      runInit(restArgs, initOptions);
      break;
    }
    // Pre-1.9 alias
    case 'experimental_install': {
      const [{ runInstallFromLock, parseInstallOptions }, { loadCliConfig }] = await Promise.all([
        import('./commands/install.ts'),
        import('./config/cli.ts'),
      ]);
      const { options: installOptions } = parseInstallOptions(restArgs);
      const { config } = await loadCliConfig(restArgs, {
        noConfig: installOptions.noConfig,
        noTelemetry: installOptions.noTelemetry,
      });
      if (!inAgent) showLogo();
      await runInstallFromLock(restArgs, config, installOptions);
      break;
    }
    case 'i':
    case 'install':
    case 'a':
    case 'add': {
      const [{ runAdd, parseAddOptions }, { loadCliConfig }] = await Promise.all([
        import('./commands/add/add.ts'),
        import('./config/cli.ts'),
      ]);
      const { source: addSource, options: addOpts, errors } = parseAddOptions(restArgs);
      // `skills install` with no source restores skills-lock.json.
      if ((command === 'i' || command === 'install') && addSource.length === 0) {
        const { runInstallFromLock, parseInstallOptions } = await import('./commands/install.ts');
        const { options: installOptions } = parseInstallOptions(restArgs);
        const { config } = await loadCliConfig(restArgs, {
          noConfig: installOptions.noConfig,
          noTelemetry: installOptions.noTelemetry,
        });
        if (!inAgent) showLogo();
        await runInstallFromLock(restArgs, config, installOptions);
        break;
      }
      if (errors.length > 0) {
        const { formatError } = await import('./diagnostics.ts');
        for (const error of errors) console.error(`Error: ${formatError(error)}`);
        // Keep stdout a single JSON value.
        if (addOpts.json) console.log('[]');
        process.exitCode = 1;
        break;
      }
      // Keep stdout valid JSON (no logo).
      if (!inAgent && !addOpts.json && !addOpts.quiet) showLogo();
      const { config } = await loadCliConfig(restArgs, {
        noConfig: addOpts.noConfig,
        noTelemetry: addOpts.noTelemetry,
        auditOverride: addOpts.audit,
      });
      await runAdd(addSource, { ...addOpts, config });
      break;
    }
    case 'use': {
      const [{ runUse, parseUseOptions }, { loadCliConfig }] = await Promise.all([
        import('./commands/use.ts'),
        import('./config/cli.ts'),
      ]);
      const {
        source: useSource,
        options: useOptions,
        errors: useErrors,
      } = parseUseOptions(restArgs);
      const { config } = await loadCliConfig(restArgs, {
        noConfig: useOptions.noConfig,
        auditOverride: useOptions.audit,
      });
      await runUse(useSource, { ...useOptions, config }, useErrors);
      break;
    }
    case 'remove':
    case 'rm':
    case 'r': {
      const [{ removeCommand, parseRemoveOptions }, { loadCliConfig }] = await Promise.all([
        import('./commands/remove.ts'),
        import('./config/cli.ts'),
      ]);
      const { skills, options: removeOptions } = parseRemoveOptions(restArgs);
      const { config } = await loadCliConfig(restArgs, {
        noConfig: removeOptions.noConfig,
        noTelemetry: removeOptions.noTelemetry,
      });
      await removeCommand(skills, { ...removeOptions, config });
      break;
    }
    case 'sync':
    // Pre-1.9 alias
    case 'experimental_sync': {
      const [{ runSync, parseSyncOptions }, { loadCliConfig }] = await Promise.all([
        import('./commands/sync.ts'),
        import('./config/cli.ts'),
      ]);
      const { options: syncOptions } = parseSyncOptions(restArgs);
      const { config } = await loadCliConfig(restArgs, {
        noConfig: syncOptions.noConfig,
        noTelemetry: syncOptions.noTelemetry,
      });
      if (!inAgent) showLogo();
      await runSync(restArgs, { ...syncOptions, config });
      break;
    }
    case 'check':
    case 'update':
    case 'upgrade': {
      const [{ runUpdate }, { loadCliConfig }] = await Promise.all([
        import('./commands/update/update.ts'),
        import('./config/cli.ts'),
      ]);
      const auditOverride = restArgs.includes('--audit')
        ? true
        : restArgs.includes('--bypass-audit')
          ? false
          : undefined;
      const { config } = await loadCliConfig(restArgs, { auditOverride });
      await runUpdate(restArgs, command === 'check' ? 'check' : 'update', config);
      break;
    }
    case 'migrate': {
      const [{ runMigrate }, { loadCliConfig }] = await Promise.all([
        import('./commands/migrate.ts'),
        import('./config/cli.ts'),
      ]);
      const { config } = await loadCliConfig(restArgs);
      await runMigrate(restArgs, config);
      break;
    }

    default: {
      const { diagnostics, formatError } = await import('./diagnostics.ts');
      console.log(formatError(diagnostics.SKILLS_UNKNOWN_COMMAND({ command })));
      process.exitCode = 1;
    }
  }
}

// Drain the event loop instead of process.exit() to avoid Windows libuv UV_HANDLE_CLOSING aborts during telemetry socket teardown.
main()
  .catch(async (error: unknown) => {
    const { diagnostics, formatError } = await import('./diagnostics.ts');
    if (!diagnostics.is(error)) {
      throw error;
    }
    console.error(`Error: ${formatError(error)}`);
    process.exitCode = 1;
  })
  .finally(() => {
    cleanupKeybindings?.();
    return flushTelemetryFn?.();
  });
