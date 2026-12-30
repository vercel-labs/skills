import { spawn } from 'child_process';
import { existsSync, readFileSync, statSync } from 'fs';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'fs/promises';
import { delimiter, dirname, join, normalize, relative, resolve, sep } from 'path';
import { tmpdir } from 'os';
import { agents, getUseSupportedAgents } from '../agents/definitions.ts';
import { isRunningInAgent } from '../agents/detect.ts';
import { tryBlobInstall, type BlobInstallResult, type BlobSkill } from '../sources/blob.ts';
import type { Diagnostic } from 'nostics';
import { diagnostics, formatError } from '../diagnostics.ts';
import { parseCliArgs } from './args.ts';
import { checkCommitPolicy, commitPolicy } from '../security/commit-policy.ts';
import { cloneRepo, cleanupTempDir, fetchSubmodules } from '../sources/git.ts';
import { copyDirectory, sanitizeName } from '../agents/installer.ts';
import { getGitHubToken } from '../lock/global.ts';
import { discoverSkills, filterSkills, getSkillDisplayName } from '../skills/discovery.ts';
import { getOwnerRepo, parseAddSource, resolveTreeRef } from '../sources/parser.ts';
import type { AgentType, Skill } from '../types.ts';
import { downloadSource } from '../sources/download.ts';
import { confirmFlaggedSkill, findFlaggedAudits } from '../security/audit.ts';
import type { SkillsConfig } from '../api/types.ts';
import { wellKnownProvider, type WellKnownFileContent } from '../sources/wellknown.ts';

export interface UseOptions {
  skill?: string;
  agent?: string[];
  fullDepth?: boolean;
  bypassAudit?: boolean;
  audit?: boolean;
  noConfig?: boolean;
  help?: boolean;
  config?: SkillsConfig;
}

export interface ParseUseOptionsResult {
  source: string[];
  options: UseOptions;
  errors: Diagnostic[];
}

export type UseSkill =
  | {
      kind: 'blob';
      name: string;
      directoryName: string;
      rawContent: string;
      files: Array<{ path: string; contents: string }>;
      executables?: ReadonlySet<string>;
    }
  | {
      kind: 'disk';
      name: string;
      directoryName: string;
      rawContent?: string;
      path: string;
    }
  | {
      kind: 'well-known';
      name: string;
      directoryName: string;
      rawContent: string;
      files: Map<string, WellKnownFileContent>;
      executables?: ReadonlySet<string>;
    };

export interface MaterializedUseSkill {
  tempRoot: string;
  skillDir: string;
  skillMd: string;
  hasSupportingFiles: boolean;
}

export interface AgentProcess {
  on: (event: 'error' | 'close', listener: (...args: any[]) => void) => AgentProcess;
}

export type AgentSpawn = (
  command: string,
  args: string[],
  options: { stdio: 'inherit' }
) => AgentProcess;

const BLOB_ALLOWED_OWNERS = ['vercel', 'vercel-labs', 'heygen-com', 'remotion-dev'];

const USE_OPTIONS = {
  help: { type: 'boolean', short: 'h' },
  'full-depth': { type: 'boolean' },
  'no-full-depth': { type: 'boolean' },
  'bypass-audit': { type: 'boolean' },
  audit: { type: 'boolean' },
  'no-config': { type: 'boolean' },
  skill: { type: 'string', short: 's', value: 'a skill name', single: true },
  agent: { type: 'list', short: 'a', value: 'an agent name' },
} as const;

const defaultSpawn: AgentSpawn = (command, args) =>
  spawn(command, args, { stdio: 'inherit' }) as AgentProcess;

/**
 * npm and pnpm install CLIs on Windows as `<command>.cmd` shims, which only cmd.exe can run. It would
 * cut the prompt at its first line break, so find the program behind the shim and start that directly.
 */
function resolveCommandShim(command: string): [file: string, ...args: string[]] {
  if (process.platform !== 'win32') return [command];

  const dirs = (process.env.PATH ?? '')
    .split(delimiter)
    .map((dir) => dir.replace(/^"|"$/g, ''))
    .filter(Boolean);
  const findOnPath = (file: string) =>
    dirs
      .map((dir) => join(dir, file))
      .find((filePath) => {
        try {
          return statSync(filePath).isFile();
        } catch {
          return false;
        }
      });

  // spawn finds an .exe on its own.
  const shim = findOnPath(`${command}.exe`) ? undefined : findOnPath(`${command}.cmd`);
  if (!shim) return [command];

  let script: string;
  try {
    script = readFileSync(shim, 'utf-8');
  } catch {
    return [command];
  }
  const target = /"%(?:~dp0|dp0%)\\([^"]+)"\s+%\*/.exec(script)?.[1];
  if (!target) return [command];

  const program = join(dirname(shim), ...target.split(/[\\/]/));
  if (/\.exe$/i.test(program)) return [program];
  // Shims for Node.js scripts look for a node.exe next to them first.
  return script.includes('\\node.exe"') ? [process.execPath, program] : [command];
}

function unsupportedAgent(agent: AgentType): Diagnostic {
  return diagnostics.SKILLS_USE_AGENT_UNSUPPORTED({
    agent: agents[agent].displayName,
    supported: getUseSupportedAgents(),
  });
}

function getUseHelp(): string {
  return `Usage: skills use <source>[@<skill>] [options]

Generate a prompt for using one skill without installing it.

Options:
  -s, --skill <skill>   Select the skill to use
  -a, --agent <agent>   Start one supported agent interactively (${getUseSupportedAgents().join(', ')})
  --full-depth          Search nested directories like skills add --full-depth
  --bypass-audit        Skip skills.sh security audit checks
  -h, --help            Show this help message

Examples:
  skills use vercel-labs/agent-skills@web-design-guidelines | claude
  skills use vercel-labs/agent-skills --skill web-design-guidelines --agent claude-code
  skills use vercel-labs/agent-skills@web-design-guidelines --agent codex`;
}

export function parseUseOptions(args: string[]): ParseUseOptionsResult {
  const { values, positionals, errors } = parseCliArgs(args, USE_OPTIONS);
  const fullDepth = values['full-depth'] ? true : values['no-full-depth'] ? false : undefined;
  const audit = values.audit ? true : values['bypass-audit'] ? false : undefined;
  const options: UseOptions = {
    help: values.help,
    fullDepth,
    bypassAudit: values['bypass-audit'],
    audit,
    noConfig: values['no-config'],
    skill: values.skill,
    agent: values.agent,
  };

  if (options.agent && options.agent.length > 0) {
    const validAgents = Object.keys(agents);
    const invalidAgents = options.agent.filter(
      (agent) => agent !== '*' && !validAgents.includes(agent)
    );
    if (options.agent.includes('*')) errors.push(diagnostics.SKILLS_USE_AGENT_WILDCARD());
    if (options.agent.length > 1) errors.push(diagnostics.SKILLS_USE_MULTIPLE_AGENTS());
    if (invalidAgents.length > 0) {
      errors.push(
        diagnostics.SKILLS_INVALID_AGENTS({ invalid: invalidAgents, valid: validAgents })
      );
    }
  }

  return { source: positionals, options, errors };
}

export function buildUsePrompt(input: {
  skillMd: string;
  supportDir?: string;
  hasSupportingFiles: boolean;
}): string {
  const sections = [
    "You are being given a Skill to execute for the user's next request.",
    'Use the following SKILL.md as your instructions:',
    `<SKILL.md>\n${input.skillMd}\n</SKILL.md>`,
  ];

  if (input.hasSupportingFiles && input.supportDir) {
    sections.push(
      `Supporting files for this skill were downloaded to:\n${input.supportDir}\n\nWhen the SKILL.md references relative paths, read them from that directory.`
    );
  }

  return sections.join('\n\n') + '\n';
}

/** Materialize the skill into a temp dir left on disk after exit so piped agents (e.g. `| claude`) can read supporting files. */
export async function materializeUseSkill(skill: UseSkill): Promise<MaterializedUseSkill> {
  const tempRoot = await mkdtemp(join(tmpdir(), 'skills-use-'));
  const skillDir = join(tempRoot, sanitizeName(skill.directoryName || skill.name));

  if (!isPathSafe(tempRoot, skillDir)) {
    throw diagnostics.SKILLS_UNSAFE_SKILL_NAME();
  }

  await mkdir(skillDir, { recursive: true });

  if (skill.kind === 'disk') {
    await copyDirectory(skill.path, skillDir);
  } else {
    const fileEntries: Iterable<readonly [string, WellKnownFileContent]> =
      skill.kind === 'blob'
        ? skill.files.map((file) => [file.path, file.contents] as const)
        : skill.files;

    for (const [relativePath, contents] of fileEntries) {
      const fullPath = join(skillDir, relativePath);
      if (!isPathSafe(skillDir, fullPath)) continue;
      await mkdir(dirname(fullPath), { recursive: true });
      const mode = skill.executables?.has(relativePath) ? 0o755 : undefined;
      await writeFile(fullPath, contents, { encoding: 'utf-8', mode });
    }
  }

  const skillMd = skill.rawContent ?? (await readFile(join(skillDir, 'SKILL.md'), 'utf-8'));
  const hasSupportingFiles = await containsSupportingFiles(skillDir, skillDir);

  return { tempRoot, skillDir, skillMd, hasSupportingFiles };
}

interface PickSkillOptions<T> {
  selector?: string;
  source: string;
  getName: (item: T) => string;
  match: (items: T[], selector: string) => T[];
  onEmpty?: () => Diagnostic;
}

function pickSkill<T>(items: T[], options: PickSkillOptions<T>): T {
  if (items.length === 0) {
    throw (options.onEmpty ?? diagnostics.SKILLS_NO_VALID_SKILLS)();
  }

  if (!options.selector) {
    if (items.length === 1) return items[0]!;
    throw diagnostics.SKILLS_MULTIPLE_SKILLS_IN_SOURCE({
      source: options.source,
      names: items.map(options.getName),
    });
  }

  const matched = options.match(items, options.selector);
  if (matched.length === 0) {
    throw diagnostics.SKILLS_USE_NO_MATCHING_SKILL({
      selector: options.selector,
      available: items.map(options.getName),
    });
  }
  if (matched.length > 1) {
    throw diagnostics.SKILLS_AMBIGUOUS_SKILL_SELECTOR({ selector: options.selector });
  }

  return matched[0]!;
}

async function resolveUseSkill(
  source: string,
  options: UseOptions,
  registerTempDir: (dir: string) => void,
  useAgent?: AgentType
): Promise<UseSkill | null> {
  const parsed = await resolveTreeRef(source, parseAddSource(source));
  const { skillFilter, type, url, localPath, subpath, ref } = parsed;

  if (skillFilter && options.skill && skillFilter.toLowerCase() !== options.skill.toLowerCase()) {
    throw diagnostics.SKILLS_CONFLICTING_SKILL_SELECTORS({
      fromSource: skillFilter,
      fromOption: options.skill,
    });
  }

  const selector = options.skill ?? skillFilter;
  const includeInternal = selector !== undefined || options.config?.includeInternal === true;
  const fullDepth = options.fullDepth ?? options.config?.fullDepth ?? false;

  const discover = (dir: string, sub?: string) =>
    discoverSkills(dir, sub, { includeInternal, fullDepth });
  const toDiskSkill = (skill: Skill): UseSkill => ({
    kind: 'disk',
    name: skill.name,
    directoryName: skill.name,
    rawContent: skill.rawContent,
    path: skill.path,
  });
  const pickDiskSkill = (skills: Skill[]) =>
    pickSkill(skills, {
      selector,
      source,
      getName: getSkillDisplayName,
      match: (list, query) => filterSkills(list, [query]),
    });
  const downloadAndDiscover = async (downloadUrl: string) => {
    const downloaded = await downloadSource(downloadUrl);
    registerTempDir(downloaded.tempDir);
    return discover(downloaded.rootDir);
  };

  if (type === 'well-known') {
    const discovered = await wellKnownProvider.discoverSkills(url, { includeInternal });
    if (discovered.length === 0) {
      return toDiskSkill(pickDiskSkill(await downloadAndDiscover(url)));
    }
    const chosen = await pickSkill(discovered, {
      selector,
      source,
      getName: (skill) => skill.installName,
      match: (list, query) => {
        const lower = query.toLowerCase();
        return list.filter(
          (skill) => skill.installName.toLowerCase() === lower || skill.name.toLowerCase() === lower
        );
      },
      onEmpty: diagnostics.SKILLS_WELLKNOWN_INDEX_NOT_FOUND,
    }).load();

    return {
      kind: 'well-known',
      name: chosen.name,
      directoryName: chosen.installName,
      rawContent: chosen.content,
      files: chosen.files,
      executables: chosen.executables,
    };
  }

  let skills: Skill[];
  let blobResult: BlobInstallResult | null = null;

  if (type === 'download') {
    skills = await downloadAndDiscover(url);
  } else if (type === 'local') {
    if (!existsSync(localPath!)) {
      fail(diagnostics.SKILLS_LOCAL_PATH_NOT_FOUND({ path: localPath! }));
    }
    skills = await discover(localPath!, subpath);
  } else {
    const policy = commitPolicy();
    const ownerRepo = type === 'github' && !fullDepth && !policy ? getOwnerRepo(parsed) : null;
    const owner = ownerRepo?.split('/')[0]?.toLowerCase();
    if (ownerRepo && owner && BLOB_ALLOWED_OWNERS.includes(owner)) {
      blobResult = await tryBlobInstall(ownerRepo, {
        subpath,
        skillFilter: selector,
        ref,
        getToken: getGitHubToken,
        includeInternal,
      });
    }

    if (blobResult) {
      skills = blobResult.skills;
    } else {
      const clonedDir = await cloneRepo(url, ref);
      registerTempDir(clonedDir);
      if (policy) await checkCommitPolicy(clonedDir, url, policy);
      await fetchSubmodules(clonedDir);
      skills = await discover(clonedDir, subpath);
    }
  }

  const selected = pickDiskSkill(skills);

  // Prompt on flagged audits only when launching an agent in an interactive TTY (keep piped stdout clean).
  if (!options.bypassAudit) {
    const flagged = (await findFlaggedAudits([{ parsed, skills: [selected] }])).get(selected);
    const allowed = await confirmFlaggedSkill(flagged, {
      prompt: Boolean(useAgent && process.stdin.isTTY && !(await isRunningInAgent())),
      message: (name) => `Use ${name} with ${agents[useAgent!].displayName} anyway?`,
      onDecline: (name) => console.error(`Skipped ${name}`),
    });
    if (!allowed) return null;
  }

  if (!blobResult || !Array.isArray((selected as BlobSkill).files)) {
    return toDiskSkill(selected);
  }

  const blobSkill = selected as BlobSkill;
  const rawContent =
    blobSkill.rawContent ??
    blobSkill.files.find((file) => file.path.toLowerCase() === 'skill.md')?.contents ??
    '';

  return {
    kind: 'blob',
    name: blobSkill.name,
    directoryName: blobSkill.name,
    rawContent,
    files: blobSkill.files,
    executables: blobSkill.executables,
  };
}

export async function runUse(
  sourceArgs: string[],
  options: UseOptions = {},
  parseErrors: Diagnostic[] = []
): Promise<void> {
  let cloneTempDir: string | null = null;
  const cleanupClone = async () => {
    if (!cloneTempDir) return;
    await cleanupTempDir(cloneTempDir).catch(() => {});
    cloneTempDir = null;
  };

  try {
    if (options.help) {
      console.log(getUseHelp());
      return;
    }

    if (parseErrors.length > 0) fail(...parseErrors);
    if (sourceArgs.length === 0) {
      fail(diagnostics.SKILLS_MISSING_ARGUMENT({ name: 'source' }), `\n${getUseHelp()}`);
    }
    if (sourceArgs.length > 1) {
      fail(diagnostics.SKILLS_MULTIPLE_SOURCES({ received: sourceArgs }));
    }

    const useAgent = options.agent?.[0] as AgentType | undefined;
    if (useAgent && !agents[useAgent].useCommand) {
      fail(unsupportedAgent(useAgent));
    }

    const selectedSkill = await resolveUseSkill(
      sourceArgs[0]!,
      options,
      (dir) => {
        cloneTempDir = dir;
      },
      useAgent
    );
    if (!selectedSkill) {
      await cleanupClone();
      return;
    }

    const materialized = await materializeUseSkill(selectedSkill);
    await cleanupClone();

    const prompt = buildUsePrompt({
      skillMd: materialized.skillMd,
      supportDir: materialized.skillDir,
      hasSupportingFiles: materialized.hasSupportingFiles,
    });

    if (useAgent) {
      const exitCode = await launchAgentInteractively(useAgent, prompt);
      if (exitCode !== 0) process.exit(exitCode);
      return;
    }

    process.stdout.write(prompt);
  } catch (error) {
    await cleanupClone();
    fail(error instanceof Error ? error : 'Unknown error');
  }
}

export async function launchAgentInteractively(
  agent: AgentType,
  prompt: string,
  spawnImpl: AgentSpawn = defaultSpawn
): Promise<number> {
  const command = agents[agent].useCommand;
  if (!command) throw unsupportedAgent(agent);
  const [file, ...args] = resolveCommandShim(command);

  return new Promise<number>((resolve, reject) => {
    const child = spawnImpl(file, [...args, prompt], { stdio: 'inherit' });
    let settled = false;

    child.on('error', (error: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      reject(
        error.code === 'ENOENT'
          ? diagnostics.SKILLS_USE_AGENT_COMMAND_NOT_FOUND({
              agent: agents[agent].displayName,
              command,
            })
          : error
      );
    });

    child.on('close', (code: number | null) => {
      if (settled) return;
      settled = true;
      resolve(code ?? 1);
    });
  });
}

async function containsSupportingFiles(rootDir: string, currentDir: string): Promise<boolean> {
  for (const entry of await readdir(currentDir, { withFileTypes: true })) {
    const entryPath = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      if (await containsSupportingFiles(rootDir, entryPath)) return true;
    } else if (relative(rootDir, entryPath).split(sep).join('/').toLowerCase() !== 'skill.md') {
      return true;
    }
  }
  return false;
}

function isPathSafe(basePath: string, targetPath: string): boolean {
  const normalizedBase = normalize(resolve(basePath));
  const normalizedTarget = normalize(resolve(targetPath));
  return normalizedTarget.startsWith(normalizedBase + sep) || normalizedTarget === normalizedBase;
}

function fail(...errors: unknown[]): never {
  for (const error of errors) {
    console.error(error instanceof Error ? formatError(error) : String(error));
  }
  process.exit(1);
}
