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

const FOOTER = `Discover more skills at ${TEXT}https://skills.sh/${RESET}\n`;

const COMMAND_ALIASES: Record<string, string> = {
  search: 'find',
  f: 'find',
  s: 'find',
  a: 'add',
  i: 'install',
  rm: 'remove',
  r: 'remove',
  experimental_sync: 'sync',
  ls: 'list',
  upgrade: 'update',
  '-h': '--help',
  '-v': '--version',
};

function showLogo(): void {
  console.log();
  LOGO_LINES.forEach((line, index) => {
    console.log(`${GRAYS[index]}${line}${RESET}`);
  });
}

type HelpRow = readonly [label: string, description: string] | string;

function formatSection(title: string, rows: readonly HelpRow[], columnWidth = 23): string {
  const formattedRows = rows.map((row) =>
    typeof row === 'string' ? `  ${row}` : `  ${row[0].padEnd(columnWidth)}${row[1]}`
  );
  return `${BOLD}${title}:${RESET}\n${formattedRows.join('\n')}`;
}

function showBanner(): void {
  const bannerCommands: Array<readonly [command: string, arg: string, description: string] | null> =
    [
      ['add', '<package>', 'Add a new skill'],
      ['use', '<package>@<skill>', 'Use a skill without installing'],
      ['remove', '', 'Remove installed skills'],
      ['list', '', 'List installed skills'],
      ['find', '[query]', 'Search for skills'],
      null,
      ['update', '', 'Update installed skills'],
      null,
      ['install', '', 'Restore from skills-lock.json'],
      ['init', '[name]', 'Create a new skill'],
      ['sync', '', 'Sync skills from node_modules'],
      ['config', '', 'View and edit YAML configuration'],
    ];

  showLogo();
  const body = bannerCommands.map((entry) => {
    if (!entry) return '';
    const [command, arg, description] = entry;
    const labelLength = command.length + (arg ? arg.length + 1 : 0);
    const padding = ' '.repeat(Math.max(1, 21 - labelLength));
    const argText = arg ? ` ${DIM}${arg}` : '';
    return `  ${DIM}$${RESET} ${TEXT}npx skills ${command}${argText}${RESET}${padding}${DIM}${description}${RESET}`;
  });
  console.log(
    `\n${DIM}The open agent skills ecosystem${RESET}\n\n${body.join('\n')}\n\n${DIM}try:${RESET} npx skills add vercel-labs/agent-skills\n\n${FOOTER}`
  );
}

function showHelp(): void {
  const examples: Array<readonly [command: string, description?: string]> = [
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

  const sections = [
    formatSection(
      'Manage Skills',
      [
        ['add <package>', 'Add a skill package (alias: a)'],
        '                     e.g. vercel-labs/agent-skills',
        '                          notion',
        '                          https://notion.so/<skill-page>',
        '                          https://github.com/vercel-labs/agent-skills',
        'use <package>@<skill>',
        '                     Generate a prompt for using one skill without installing it',
        ['remove [skills]', 'Remove installed skills'],
        ['list, ls', 'List installed skills'],
        ['find [query]', 'Search for skills interactively'],
      ],
      21
    ),
    formatSection('Find Options', [
      ['--owner <owner>', 'Search only repositories from a GitHub owner'],
    ]),
    formatSection(
      'Updates',
      [['update [skills...]', 'Update skills to latest versions (alias: upgrade)']],
      21
    ),
    formatSection('Update Options', [
      ['-g, --global', 'Update global skills only'],
      ['-p, --project', 'Update project skills only'],
      ['-y, --yes', 'Skip scope prompt (auto-detect: project if in a project, else global)'],
      ['--source <source>', 'Only check or update skills from this lock source'],
      ['--prune', 'Remove verified project skills deleted upstream'],
      ['--discover', 'Install new skills from tracked Git sources'],
      ['--bypass-audit', 'Skip skills.sh security audit checks'],
    ]),
    formatSection(
      'Project',
      [
        ['install', 'Restore skills from skills-lock.json (alias: i)'],
        '                     With a package, works like add',
        ['init [name]', 'Initialize a skill (creates <name>/SKILL.md or ./SKILL.md)'],
        ['sync', 'Sync skills from node_modules into agent directories'],
        ['config [subcommand]', 'View, edit, and validate local/global YAML configuration'],
      ],
      21
    ),
    formatSection('Install Options', [
      ['-a, --agent <agents>', 'Link to these agents (default: last selected, else detected)'],
      ['--dry-run', 'Show what would be restored without installing anything'],
      ['--frozen-lockfile', 'Fail instead of changing skills-lock.json (default in CI)'],
      ['--no-frozen-lockfile', 'Allow skills-lock.json to change in CI'],
      ['--force', 'Reinstall skills that are already installed'],
    ]),
    formatSection('Add Options', [
      ['-g, --global', 'Install skill globally (user-level) instead of project-level'],
      ['-p, --project', 'Install skill to the current project (overrides scope: global)'],
      ['-a, --agent <agents>', "Specify agents to install to (use '*' for all agents)"],
      ['-s, --skill <skills>', "Specify skill names or glob patterns (use '*' for all skills)"],
      ['-l, --list', 'List available skills in the repository without installing'],
      ['-y, --yes', 'Skip confirmation prompts'],
      ['--copy', 'Copy files instead of symlinking to agent directories'],
      ['--symlink', 'Symlink to agent directories (overrides mode: copy)'],
      ['--rename <name>', 'Install the one selected skill under a new name'],
      ['--metadata <json>', 'Attach valid JSON to the install telemetry event'],
      ['--subagent <names>', "Install to Eve subagents (use 'root' for the root agent)"],
      ['--all', "Shorthand for --skill '*' --agent '*' -y"],
      ['--full-depth', 'Search all subdirectories even when a root SKILL.md exists'],
      ['--no-full-depth', 'Disable full-depth discovery (overrides fullDepth: true)'],
      ['--no-lockfile', 'Skip writing skills-lock.json or the global lock file'],
      ['--no-telemetry', 'Disable telemetry for this invocation'],
      ['--no-config', 'Ignore local and global YAML config files'],
      ['--json', 'Output results as JSON (machine-readable, no ANSI codes)'],
      ['-q, --quiet', 'Suppress informational output'],
      ['--audit', 'Run skills.sh security audit checks (overrides audit: false)'],
      ['--bypass-audit', 'Skip skills.sh security audit checks'],
      ['--gitignore', 'Add project-scoped installed skill paths to .gitignore'],
      ['--no-gitignore', 'Do not modify .gitignore (overrides gitignore: always)'],
    ]),
    formatSection('Use Options', [
      ['-s, --skill <skill>', 'Specify the skill to use'],
      ['-a, --agent <agent>', 'Start one supported agent interactively'],
      ['--full-depth', 'Search all subdirectories even when a root SKILL.md exists'],
      ['--bypass-audit', 'Skip skills.sh security audit checks'],
    ]),
    `${formatSection('Remove Options', [
      ['-g, --global', 'Remove from global scope'],
      ['-a, --agent <agents>', 'Remove from specific agents (omit to clean all agent links)'],
      ['-s, --skill <skills>', "Specify skills to remove (use '*' for all skills)"],
      ['-y, --yes', 'Skip confirmation prompts'],
      ['-q, --quiet', 'Suppress informational output'],
      ['--all', 'Remove every installed skill (-y implied). Do not combine with named skills.'],
    ])}\n  \n${formatSection('Sync Options', [
      ['-a, --agent <agents>', "Specify agents to install to (use '*' for all agents)"],
      ['-y, --yes', 'Skip confirmation prompts'],
      ['--copy', 'Copy skills instead of linking them to node_modules'],
      ['--dry-run', 'Show what would change without changing anything'],
      ['--no-cleanup', 'Keep skills whose package no longer ships them'],
      ['--no-remote', 'Skip git sources listed in package.json skills fields'],
      ['--frozen-lockfile', 'Fail instead of changing skills-lock.json (default in CI)'],
      ['--no-frozen-lockfile', 'Allow skills-lock.json to change in CI'],
      [
        '--gitignore [mode]',
        'Manage .gitignore for synced skills: auto, always, never (default: auto)',
      ],
      ['--no-gitignore', 'Do not modify .gitignore'],
      ['-r, --recursive', 'Also sync the dependencies of each workspace package'],
      ['--include <patterns>', 'Only sync matching packages (<pkg>) or skills (<pkg>#<skill>)'],
      ['--exclude <patterns>', 'Skip matching packages (<pkg>) or skills (<pkg>#<skill>)'],
    ])}`,
    formatSection('List Options', [
      ['-g, --global', 'List global skills (default: project)'],
      ['-a, --agent <agents>', 'Filter by specific agents'],
      ['--json', 'Output as JSON (machine-readable, no ANSI codes)'],
    ]),
    formatSection(
      'Options',
      [
        ['--help, -h', 'Show this help message'],
        ['--version, -v', 'Show version number'],
      ],
      18
    ),
  ];

  console.log(
    `\n${BOLD}Usage:${RESET} skills <command> [options]\n\n${sections.join('\n\n')}\n\n${BOLD}Examples:${RESET}\n${formattedExamples}\n\n${FOOTER}`
  );
}

function showRemoveHelp(): void {
  const examples: Array<readonly [command: string, padding: number, description: string]> = [
    ['skills remove', 27, 'interactive selection'],
    ['skills remove my-skill', 19, 'remove specific skill'],
    ['skills remove skill1 skill2 -y', 11, 'remove multiple skills'],
    ['skills remove --global my-skill', 10, 'remove from global scope'],
    ['skills rm --agent claude-code my-skill', 3, 'remove from specific agent'],
    ['skills remove --all', 22, 'remove all skills'],
    ["skills remove --skill '*' -a cursor", 6, 'remove all skills from cursor'],
  ];

  const formattedExamples = examples
    .map(
      ([command, padding, description]) =>
        `  ${DIM}$${RESET} ${command}${' '.repeat(padding)}${DIM}# ${description}${RESET}`
    )
    .join('\n');

  const argumentsSection = formatSection(
    'Arguments',
    [['skills', 'Optional skill names to remove (space-separated)']],
    18
  );
  const optionsSection = formatSection(
    'Options',
    [
      ['-g, --global', 'Remove from global scope (~/) instead of project scope'],
      ['-a, --agent', 'Remove from specific agents (omit to clean all agent links)'],
      ['-s, --skill', "Specify skills to remove (use '*' for all skills)"],
      ['-y, --yes', 'Skip confirmation prompts'],
      ['-q, --quiet', 'Suppress informational output'],
      ['--all', 'Remove every installed skill (-y implied). Do not combine with named skills.'],
    ],
    19
  );

  console.log(
    `\n${BOLD}Usage:${RESET} skills remove [skills...] [options]\n\n${BOLD}Description:${RESET}\n  Remove installed skills from agents. If no skill names are provided,\n  an interactive selection menu will be shown.\n\n${argumentsSection}\n\n${optionsSection}\n\n${BOLD}Examples:${RESET}\n${formattedExamples}\n\n${FOOTER}`
  );
}

// ============================================
// Main
// ============================================

async function main(): Promise<void> {
  const args = process.argv.slice(2);

  if (args.length === 0) {
    const { isRunningInAgent } = await import('./agents/detect.ts');
    if (!(await isRunningInAgent())) {
      showBanner();
    }
    return;
  }

  const rawCommand = args[0]!;
  const restArgs = args.slice(1);
  const command = COMMAND_ALIASES[rawCommand] ?? rawCommand;

  if (command === '--version') {
    console.log(getVersion());
    return;
  }

  if (command === '--help') {
    showHelp();
    return;
  }

  // Subcommand --help / -h must short-circuit before dispatch so that running
  // e.g. `skills update --help` prints help instead of executing the update
  // flow. Without this pre-check, every subcommand handler that doesn't
  // inspect `--help` itself ends up running its side-effecting work.
  if (restArgs.includes('--help') || restArgs.includes('-h')) {
    if (command === 'remove') {
      showRemoveHelp();
    } else if (command === 'config') {
      const { runConfig } = await import('./commands/config.ts');
      await runConfig(['--help']);
    } else {
      showHelp();
    }
    return;
  }

  if (command === 'list') {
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

  const [{ isRunningInAgent }] = await Promise.all([
    import('./agents/detect.ts'),
    ensureTelemetry(),
  ]);
  const inAgent = await isRunningInAgent();

  const restoreFromLock = async () => {
    const [{ runInstallFromLock, parseInstallOptions }, { loadCliConfig }] = await Promise.all([
      import('./commands/install.ts'),
      import('./config/cli.ts'),
    ]);
    const { options } = parseInstallOptions(restArgs);
    const { config } = await loadCliConfig(restArgs, {
      noConfig: options.noConfig,
      noTelemetry: options.noTelemetry,
    });
    if (!inAgent) showLogo();
    await runInstallFromLock(restArgs, config, options);
  };

  switch (command) {
    case 'find': {
      const [{ runFind, parseFindOptions }, { loadCliConfig }] = await Promise.all([
        import('./commands/find.ts'),
        import('./config/cli.ts'),
      ]);
      const parsedFind = parseFindOptions(restArgs);
      if (parsedFind.errors.length === 0) {
        await loadCliConfig(restArgs);
        if (!inAgent) {
          showLogo();
          console.log();
        }
      }
      await runFind(restArgs, parsedFind);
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
    // Pre-1.9 name, kept as a compatibility alias
    case 'experimental_install': {
      await restoreFromLock();
      break;
    }
    case 'install':
    case 'add': {
      const [{ runAdd, parseAddOptions }, { loadCliConfig }] = await Promise.all([
        import('./commands/add/add.ts'),
        import('./config/cli.ts'),
      ]);
      const { source, options, errors } = parseAddOptions(restArgs);
      // `skills install` with no source restores skills-lock.json, like `npm install`
      if (command === 'install' && source.length === 0) {
        await restoreFromLock();
        break;
      }
      if (errors.length > 0) {
        const { formatError } = await import('./diagnostics.ts');
        for (const error of errors) console.error(`Error: ${formatError(error)}`);
        // JSON mode promises exactly one JSON value on stdout, even here
        if (options.json) console.log('[]');
        process.exitCode = 1;
        break;
      }
      // JSON mode must keep stdout parseable — no logo
      if (!inAgent && !options.json && !options.quiet) showLogo();
      const { config } = await loadCliConfig(restArgs, {
        noConfig: options.noConfig,
        noTelemetry: options.noTelemetry,
        auditOverride: options.audit,
      });
      await runAdd(source, { ...options, config });
      break;
    }
    case 'use': {
      const [{ runUse, parseUseOptions }, { loadCliConfig }] = await Promise.all([
        import('./commands/use.ts'),
        import('./config/cli.ts'),
      ]);
      const { source, options, errors } = parseUseOptions(restArgs);
      const { config } = await loadCliConfig(restArgs, {
        noConfig: options.noConfig,
        auditOverride: options.audit,
      });
      await runUse(source, { ...options, config }, errors);
      break;
    }
    case 'remove': {
      const [{ removeCommand, parseRemoveOptions }, { loadCliConfig }] = await Promise.all([
        import('./commands/remove.ts'),
        import('./config/cli.ts'),
      ]);
      const { skills, options } = parseRemoveOptions(restArgs);
      const { config } = await loadCliConfig(restArgs, {
        noConfig: options.noConfig,
        noTelemetry: options.noTelemetry,
      });
      await removeCommand(skills, { ...options, config });
      break;
    }
    case 'sync': {
      const [{ runSync, parseSyncOptions }, { loadCliConfig }] = await Promise.all([
        import('./commands/sync.ts'),
        import('./config/cli.ts'),
      ]);
      const { options } = parseSyncOptions(restArgs);
      const { config } = await loadCliConfig(restArgs, {
        noConfig: options.noConfig,
        noTelemetry: options.noTelemetry,
      });
      if (!inAgent) showLogo();
      await runSync(restArgs, { ...options, config });
      break;
    }
    case 'check':
    case 'update': {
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
    default: {
      const { diagnostics, formatError } = await import('./diagnostics.ts');
      console.log(formatError(diagnostics.SKILLS_UNKNOWN_COMMAND({ command: rawCommand })));
      process.exitCode = 1;
    }
  }
}

// Exit by draining the event loop rather than process.exit(): on Windows,
// forcing exit while a telemetry fetch's socket teardown is still in flight
// aborts the process with a libuv UV_HANDLE_CLOSING assertion.
main()
  .catch(async (error: unknown) => {
    const { diagnostics, formatError } = await import('./diagnostics.ts');
    if (!diagnostics.is(error)) {
      throw error;
    }
    console.error(`Error: ${formatError(error)}`);
    process.exitCode = 1;
  })
  .finally(() => flushTelemetryFn?.());
