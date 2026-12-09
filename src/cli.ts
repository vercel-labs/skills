#!/usr/bin/env node
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { runAdd, parseAddOptions } from './commands/add/add.ts';
import { initTelemetry } from './commands/add/pipeline.ts';
import { runConfig } from './commands/config.ts';
import { loadCliConfig } from './config/cli.ts';
import { diagnostics as D, formatError } from './diagnostics.ts';
import { runFind, parseFindOptions } from './commands/find.ts';
import { runInit, parseInitOptions } from './commands/init.ts';
import { runInstallFromLock, parseInstallOptions } from './commands/install.ts';
import { runList } from './commands/list.ts';
import { removeCommand, parseRemoveOptions } from './commands/remove.ts';
import { runSync, parseSyncOptions } from './commands/sync.ts';
import { flushTelemetry } from './utils/telemetry.ts';
import { isRunningInAgent } from './agents/detect.ts';
import { runUpdate } from './commands/update/update.ts';
import { runUse, parseUseOptions } from './commands/use.ts';
import { BOLD, DIM, GRAYS, RESET, TEXT } from './ui/color.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
let VERSION = '0.0.0';
try {
  VERSION = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf-8')).version;
} catch {}
initTelemetry(VERSION);
const LOGO =
  '███████╗██╗  ██╗██╗██╗     ██╗     ███████╗\n██╔════╝██║ ██╔╝██║██║     ██║     ██╔════╝\n███████╗█████╔╝ ██║██║     ██║     ███████╗\n╚════██║██╔═██╗ ██║██║     ██║     ╚════██║\n███████║██║  ██╗██║███████╗███████╗███████║\n╚══════╝╚═╝  ╚═╝╚═╝╚══════╝╚══════╝╚══════╝';
const showLogo = () => {
  console.log();
  LOGO.split('\n').forEach((l, i) => console.log(`${GRAYS[i]}${l}${RESET}`));
};
const sec = (t: string, body: string, w = 23) =>
  `${BOLD}${t}:${RESET}\n` +
  body
    .split('\n')
    .map((r) => {
      const i = r.indexOf('|');
      return i < 0 ? `  ${r}` : `  ${r.slice(0, i).padEnd(w)}${r.slice(i + 1)}`;
    })
    .join('\n');
const FOOTER = `Discover more skills at ${TEXT}https://skills.sh/${RESET}\n`;
const ALIAS: Record<string, string> = Object.fromEntries(
  'search:find,f:find,s:find,a:add,i:install,rm:remove,r:remove,experimental_sync:sync,ls:list,upgrade:update,-h:--help,-v:--version'
    .split(',')
    .map((p) => p.split(':'))
);
function showBanner(): void {
  const rows =
    'add|<package>|8|Add a new skill\nuse|<package>@<skill>|1|Use a skill without installing\nremove||15|Remove installed skills\nlist||17|List installed skills\nfind|[query]|9|Search for skills\n\nupdate||15|Update installed skills\n\ninstall||14|Restore from skills-lock.json\ninit|[name]|10|Create a new skill\nsync||17|Sync skills from node_modules\nconfig||15|View and edit YAML configuration';
  showLogo();
  const body = rows.split('\n').map((r) => {
    if (!r) return '';
    const [cmd, arg, pad, desc] = r.split('|');
    return `  ${DIM}$${RESET} ${TEXT}npx skills ${cmd}${arg ? ` ${DIM}${arg}` : ''}${RESET}${' '.repeat(Number(pad))}${DIM}${desc}${RESET}`;
  });
  const out = `\n${DIM}The open agent skills ecosystem${RESET}\n\n${body.join('\n')}\n\n${DIM}try:${RESET} npx skills add vercel-labs/agent-skills\n\n${FOOTER}`;
  console.log(out);
}
function showHelp(): void {
  const exRaw =
    'skills add vercel-labs/agent-skills\nskills use vercel-labs/agent-skills@vercel-optimize | claude\nskills use vercel-labs/agent-skills --skill vercel-optimize --agent claude-code\nskills add vercel-labs/agent-skills -g\nskills add vercel-labs/agent-skills --agent claude-code cursor\nskills add vercel-labs/agent-skills --skill pr-review commit\nskills add vercel-labs/agent-skills --json -y\tJSON output\nskills remove\tinteractive remove\nskills remove web-design\tremove by name\nskills rm --global frontend-design\nskills list\tlist project skills\nskills ls -g\tlist global skills\nskills ls -a claude-code\tfilter by agent\nskills ls --json\tJSON output\nskills find\tinteractive search\nskills find typescript\tsearch by keyword\nskills find react --owner vercel\tsearch within an owner\nskills update\nskills update my-skill\tupdate a single skill\nskills update -g\tupdate global skills only\nskills install\trestore from skills-lock.json\nskills init my-skill\nskills sync\tsync from node_modules\nskills sync -y\tsync without prompts\nskills config\tshow effective configuration\nskills config set -g scope global\tset global default scope';
  const exRows = exRaw.split('\n').map((l) => l.split('\t') as [string, string?]);
  const w = Math.max(...exRows.filter(([, d]) => d).map(([c]) => c.length));
  const fmtEx = ([c, d]: [string, string?]) =>
    `  ${DIM}$${RESET} ${c}${d ? `${' '.repeat(w - c.length + 2)}${DIM}# ${d}${RESET}` : ''}`;
  const raw =
    "Manage Skills~21\nadd <package>|Add a skill package (alias: a)\n                     e.g. vercel-labs/agent-skills\n                          notion\n                          https://notion.so/<skill-page>\n                          https://github.com/vercel-labs/agent-skills\nuse <package>@<skill>\n                     Generate a prompt for using one skill without installing it\nremove [skills]|Remove installed skills\nlist, ls|List installed skills\nfind [query]|Search for skills interactively\n\nFind Options\n--owner <owner>|Search only repositories from a GitHub owner\n\nUpdates~21\nupdate [skills...]|Update skills to latest versions (alias: upgrade)\n\nUpdate Options\n-g, --global|Update global skills only\n-p, --project|Update project skills only\n-y, --yes|Skip scope prompt (auto-detect: project if in a project, else global)\n--source <source>|Only check or update skills from this lock source\n--prune|Remove verified project skills deleted upstream\n--discover|Install new skills from tracked Git sources\n--bypass-audit|Skip skills.sh security audit checks\n\nProject~21\ninstall|Restore skills from skills-lock.json (alias: i)\n                     With a package, works like add\ninit [name]|Initialize a skill (creates <name>/SKILL.md or ./SKILL.md)\nsync|Sync skills from node_modules into agent directories\nconfig [subcommand]|View, edit, and validate local/global YAML configuration\n\nInstall Options\n-a, --agent <agents>|Link to these agents (default: last selected, else detected)\n--dry-run|Show what would be restored without installing anything\n--frozen-lockfile|Fail instead of changing skills-lock.json (default in CI)\n--no-frozen-lockfile|Allow skills-lock.json to change in CI\n--force|Reinstall skills that are already installed\n\nAdd Options\n-g, --global|Install skill globally (user-level) instead of project-level\n-p, --project|Install skill to the current project (overrides scope: global)\n-a, --agent <agents>|Specify agents to install to (use '*' for all agents)\n-s, --skill <skills>|Specify skill names or glob patterns (use '*' for all skills)\n-l, --list|List available skills in the repository without installing\n-y, --yes|Skip confirmation prompts\n--copy|Copy files instead of symlinking to agent directories\n--symlink|Symlink to agent directories (overrides mode: copy)\n--rename <name>|Install the one selected skill under a new name\n--metadata <json>|Attach valid JSON to the install telemetry event\n--subagent <names>|Install to Eve subagents (use 'root' for the root agent)\n--all|Shorthand for --skill '*' --agent '*' -y\n--full-depth|Search all subdirectories even when a root SKILL.md exists\n--no-full-depth|Disable full-depth discovery (overrides fullDepth: true)\n--no-lockfile|Skip writing skills-lock.json or the global lock file\n--no-telemetry|Disable telemetry for this invocation\n--no-config|Ignore local and global YAML config files\n--json|Output results as JSON (machine-readable, no ANSI codes)\n-q, --quiet|Suppress informational output\n--audit|Run skills.sh security audit checks (overrides audit: false)\n--bypass-audit|Skip skills.sh security audit checks\n--gitignore|Add project-scoped installed skill paths to .gitignore\n--no-gitignore|Do not modify .gitignore (overrides gitignore: always)\n\nUse Options\n-s, --skill <skill>|Specify the skill to use\n-a, --agent <agent>|Start one supported agent interactively\n--full-depth|Search all subdirectories even when a root SKILL.md exists\n--bypass-audit|Skip skills.sh security audit checks\n\nRemove Options\n-g, --global|Remove from global scope\n-a, --agent <agents>|Remove from specific agents (omit to clean all agent links)\n-s, --skill <skills>|Specify skills to remove (use '*' for all skills)\n-y, --yes|Skip confirmation prompts\n-q, --quiet|Suppress informational output\n--all|Remove every installed skill (-y implied). Do not combine with named skills.\n\nSync Options\n-a, --agent <agents>|Specify agents to install to (use '*' for all agents)\n-y, --yes|Skip confirmation prompts\n--copy|Copy skills instead of linking them to node_modules\n--dry-run|Show what would change without changing anything\n--no-cleanup|Keep skills whose package no longer ships them\n--no-remote|Skip git sources listed in package.json skills fields\n--frozen-lockfile|Fail instead of changing skills-lock.json (default in CI)\n--no-frozen-lockfile|Allow skills-lock.json to change in CI\n--gitignore [mode]|Manage .gitignore for synced skills: auto, always, never (default: auto)\n--no-gitignore|Do not modify .gitignore\n-r, --recursive|Also sync the dependencies of each workspace package\n--include <patterns>|Only sync matching packages (<pkg>) or skills (<pkg>#<skill>)\n--exclude <patterns>|Skip matching packages (<pkg>) or skills (<pkg>#<skill>)\n\nList Options\n-g, --global|List global skills (default: project)\n-a, --agent <agents>|Filter by specific agents\n--json|Output as JSON (machine-readable, no ANSI codes)\n\nOptions~18\n--help, -h|Show this help message\n--version, -v|Show version number";
  const parts = raw.split('\n\n').map((b) => {
    const nl = b.indexOf('\n');
    const [t, sw] = b.slice(0, nl).split('~');
    return sec(t!, b.slice(nl + 1), sw ? Number(sw) : 23);
  });
  parts[8] = `${parts[8]}\n  \n${parts.splice(9, 1)[0]}`;
  const out = `\n${BOLD}Usage:${RESET} skills <command> [options]\n\n${parts.join('\n\n')}\n\n${BOLD}Examples:${RESET}\n${exRows.map(fmtEx).join('\n')}\n\n${FOOTER}`;
  console.log(out);
}
function showRemoveHelp(): void {
  const exRaw =
    "skills remove|27|interactive selection\nskills remove my-skill|19|remove specific skill\nskills remove skill1 skill2 -y|11|remove multiple skills\nskills remove --global my-skill|10|remove from global scope\nskills rm --agent claude-code my-skill|3|remove from specific agent\nskills remove --all|22|remove all skills\nskills remove --skill '*' -a cursor|6|remove all skills from cursor";
  const ex = exRaw
    .split('\n')
    .map((l) => {
      const [c, p, d] = l.split('|');
      return `  ${DIM}$${RESET} ${c}${' '.repeat(Number(p))}${DIM}# ${d}${RESET}`;
    })
    .join('\n');
  const opts =
    "-g, --global|Remove from global scope (~/) instead of project scope\n-a, --agent|Remove from specific agents (omit to clean all agent links)\n-s, --skill|Specify skills to remove (use '*' for all skills)\n-y, --yes|Skip confirmation prompts\n-q, --quiet|Suppress informational output\n--all|Remove every installed skill (-y implied). Do not combine with named skills.";
  const out = `\n${BOLD}Usage:${RESET} skills remove [skills...] [options]\n\n${BOLD}Description:${RESET}\n  Remove installed skills from agents. If no skill names are provided,\n  an interactive selection menu will be shown.\n\n${sec('Arguments', 'skills|Optional skill names to remove (space-separated)', 18)}\n\n${sec('Options', opts, 19)}\n\n${BOLD}Examples:${RESET}\n${ex}\n\n${FOOTER}`;
  console.log(out);
}
async function main(): Promise<void> {
  const [args, inAgent] = [process.argv.slice(2), await isRunningInAgent()];
  if (!args.length) return void (!inAgent && showBanner());
  const [command, ...rest] = args as [string, ...string[]];
  const cmd = ALIAS[command] ?? command;
  const wantHelp = rest.includes('--help') || rest.includes('-h');
  if (cmd !== '--help' && cmd !== '--version' && wantHelp) {
    return cmd === 'remove'
      ? showRemoveHelp()
      : cmd === 'config'
        ? runConfig(['--help'])
        : showHelp();
  }
  const cfg = (o?: { noConfig?: boolean; noTelemetry?: boolean; audit?: boolean }) =>
    loadCliConfig(
      rest,
      o && { noConfig: o.noConfig, noTelemetry: o.noTelemetry, auditOverride: o.audit }
    ).then((r) => r.config);
  const logo = () => !inAgent && showLogo();
  const restore = async () => {
    const { options } = parseInstallOptions(rest);
    const config = await cfg(options);
    (logo(), await runInstallFromLock(rest, config, options));
  };
  if (cmd === 'config') return runConfig(rest);
  if (cmd === 'find') {
    const p = parseFindOptions(rest);
    if (!p.errors.length) (await loadCliConfig(rest), logo(), !inAgent && console.log());
    return runFind(rest, p);
  }
  if (cmd === 'init') {
    const p = parseInitOptions(rest);
    return (logo(), console.log(), runInit(rest, p));
  }
  if (cmd === 'experimental_install') return restore();
  if (cmd === 'install' || cmd === 'add') {
    const { source, options, errors } = parseAddOptions(rest);
    if (cmd === 'install' && !source.length) return restore();
    if (errors.length) {
      errors.forEach((e) => console.error(`Error: ${formatError(e)}`));
      return (options.json && console.log('[]'), void (process.exitCode = 1));
    }
    if (!options.json && !options.quiet) logo();
    return runAdd(source, { ...options, config: await cfg(options) });
  }
  if (cmd === 'use') {
    const r = parseUseOptions(rest);
    return runUse(r.source, { ...r.options, config: await cfg(r.options) }, r.errors);
  }
  if (cmd === 'remove') {
    const r = parseRemoveOptions(rest);
    return removeCommand(r.skills, { ...r.options, config: await cfg(r.options) });
  }
  if (cmd === 'sync') {
    const { options } = parseSyncOptions(rest);
    const config = await cfg(options);
    return (logo(), runSync(rest, { ...options, config }));
  }
  if (cmd === 'list') return runList(rest, await cfg());
  if (cmd === 'check' || cmd === 'update') {
    const audit = rest.includes('--audit') || (rest.includes('--bypass-audit') ? false : undefined);
    return runUpdate(rest, cmd === 'check' ? 'check' : 'update', await cfg({ audit }));
  }
  if (cmd === '--help') return showHelp();
  if (cmd === '--version') return console.log(VERSION);
  console.log(formatError(D.SKILLS_UNKNOWN_COMMAND({ command })));
  process.exitCode = 1;
}
main()
  .catch((e: unknown) => {
    if (!D.is(e)) throw e;
    console.error(`Error: ${formatError(e)}`);
    process.exitCode = 1;
  })
  .finally(() => flushTelemetry());
