import { spawn } from 'child_process';
import { existsSync } from 'fs';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'fs/promises';
import { dirname, join, normalize, relative, resolve, sep } from 'path';
import { tmpdir } from 'os';
import { agents } from '../agents/definitions.ts';
import { tryBlobInstall, type BlobInstallResult, type BlobSkill } from '../sources/blob.ts';
import type { Diagnostic } from 'nostics';
import { diagnostics as D, formatError } from '../diagnostics.ts';
import { parseCliArgs, type OptionSpec } from './args.ts';
import { cloneRepo, cleanupTempDir } from '../sources/git.ts';
import { copyDirectory, sanitizeName } from '../agents/installer.ts';
import { getGitHubToken } from '../lock/global.ts';
import { discoverSkills, filterSkills, getSkillDisplayName } from '../skills/discovery.ts';
import { getOwnerRepo, parseSource } from '../sources/parser.ts';
import type { AgentType, Skill } from '../types.ts';
import { downloadSource } from '../sources/download.ts';
import { confirmFlaggedSkill, findFlaggedAudits } from '../security/audit.ts';
import type { SkillsConfig } from '../api/types.ts';
import { wellKnownProvider, type WellKnownFileContent } from '../sources/wellknown.ts';

type UseFlag = 'fullDepth' | 'bypassAudit' | 'audit' | 'noConfig' | 'help';
export type UseOptions = Partial<Record<UseFlag, boolean>> & {
  skill?: string;
  agent?: string[];
  config?: SkillsConfig;
};
export type ParseUseOptionsResult = { source: string[]; options: UseOptions; errors: Diagnostic[] };
type RawFiles<T> = { rawContent: string; files: T; executables?: ReadonlySet<string> };
export type UseSkill = { name: string; directoryName: string } & (
  | ({ kind: 'blob' } & RawFiles<Array<{ path: string; contents: string }>>)
  | { kind: 'disk'; rawContent?: string; path: string }
  | ({ kind: 'well-known' } & RawFiles<Map<string, WellKnownFileContent>>)
);
export type MaterializedUseSkill = Record<'tempRoot' | 'skillDir' | 'skillMd', string> & {
  hasSupportingFiles: boolean;
};
export type AgentProcess = {
  on: (event: 'error' | 'close', listener: (...args: any[]) => void) => AgentProcess;
};
export type AgentSpawn = (cmd: string, args: string[], opts: { stdio: 'inherit' }) => AgentProcess;
type PromptIn = { skillMd: string; supportDir?: string; hasSupportingFiles: boolean };
type SetStr = (d: string) => void;
type AM = Partial<Record<AgentType, string>>;
const BLOB_OWNERS = ['vercel', 'vercel-labs', 'heygen-com', 'remotion-dev'];
const USE_AGENTS: AM = { 'claude-code': 'claude', codex: 'codex', 'sarvam-code': 'sarvam-code' };
const SUPPORTED_AGENTS = Object.keys(USE_AGENTS) as AgentType[];
const defaultSpawn: AgentSpawn = (cmd, args) =>
  spawn(cmd, args, { stdio: 'inherit' }) as AgentProcess;
const unsupportedAgent = (a: AgentType) =>
  D.SKILLS_USE_AGENT_UNSUPPORTED({ agent: agents[a].displayName, supported: SUPPORTED_AGENTS });
const getUseHelp = () =>
  `Usage: skills use <source>[@<skill>] [options]\n\nGenerate a prompt for using one skill without installing it.\n\nOptions:\n  -s, --skill <skill>   Select the skill to use\n  -a, --agent <agent>   Start one supported agent interactively (${SUPPORTED_AGENTS.join(', ')})\n  --full-depth          Search nested directories like skills add --full-depth\n  --bypass-audit        Skip skills.sh security audit checks\n  -h, --help            Show this help message\n\nExamples:\n  skills use vercel-labs/agent-skills@web-design-guidelines | claude\n  skills use vercel-labs/agent-skills --skill web-design-guidelines --agent claude-code\n  skills use vercel-labs/agent-skills@web-design-guidelines --agent codex`;
export function parseUseOptions(args: string[]): ParseUseOptionsResult {
  const spec: Record<string, OptionSpec> = {
    help: { type: 'boolean', short: 'h' },
    skill: { type: 'string', short: 's', value: 'a skill name', single: true },
    agent: { type: 'list', short: 'a', value: 'an agent name' },
  };
  for (const k of 'full-depth no-full-depth bypass-audit audit no-config'.split(' '))
    spec[k] = { type: 'boolean' };
  const res = parseCliArgs(args, spec);
  const v = res.values as Record<string, any>;
  const { help, skill, agent } = v;
  const fullDepth = v['full-depth'] ? true : v['no-full-depth'] ? false : undefined;
  const audit = v.audit ? true : v['bypass-audit'] ? false : undefined;
  const [bypassAudit, noConfig] = [v['bypass-audit'], v['no-config']];
  const options: UseOptions = { help, fullDepth, bypassAudit, audit, noConfig, skill, agent };
  if (agent?.length) {
    const valid = Object.keys(agents);
    const invalid = (agent as string[]).filter((a) => a !== '*' && !valid.includes(a));
    if (agent.includes('*')) res.errors.push(D.SKILLS_USE_AGENT_WILDCARD());
    if (agent.length > 1) res.errors.push(D.SKILLS_USE_MULTIPLE_AGENTS());
    if (invalid.length) res.errors.push(D.SKILLS_INVALID_AGENTS({ invalid, valid }));
  }
  return { source: res.positionals, options, errors: res.errors };
}
export const buildUsePrompt = (i: PromptIn): string =>
  `You are being given a Skill to execute for the user's next request.\n\nUse the following SKILL.md as your instructions:\n\n<SKILL.md>\n${i.skillMd}\n</SKILL.md>${i.hasSupportingFiles && i.supportDir ? `\n\nSupporting files for this skill were downloaded to:\n${i.supportDir}\n\nWhen the SKILL.md references relative paths, read them from that directory.` : ''}\n`;
export async function materializeUseSkill(skill: UseSkill): Promise<MaterializedUseSkill> {
  const tempRoot = await mkdtemp(join(tmpdir(), 'skills-use-'));
  const skillDir = join(tempRoot, sanitizeName(skill.directoryName || skill.name));
  if (!isPathSafe(tempRoot, skillDir)) throw D.SKILLS_UNSAFE_SKILL_NAME();
  await mkdir(skillDir, { recursive: true });
  if (skill.kind === 'disk') await copyDirectory(skill.path, skillDir);
  else {
    const entries: Iterable<readonly [string, WellKnownFileContent]> =
      skill.kind === 'blob' ? skill.files.map((f) => [f.path, f.contents] as const) : skill.files;
    for (const [rel, contents] of entries) {
      const full = join(skillDir, rel);
      if (!isPathSafe(skillDir, full)) continue;
      await mkdir(dirname(full), { recursive: true });
      const mode = skill.executables?.has(rel) ? 0o755 : undefined;
      await writeFile(full, contents, { encoding: 'utf-8', mode });
    }
  }
  const skillMd = skill.rawContent ?? (await readFile(join(skillDir, 'SKILL.md'), 'utf-8'));
  const hasSupportingFiles = await hasSupportFiles(skillDir, skillDir);
  return { tempRoot, skillDir, skillMd, hasSupportingFiles };
}
type PickCfg<T> = {
  sel?: string;
  src: string;
  name: (x: T) => string;
  match: (xs: T[], q: string) => T[];
  empty?: () => Diagnostic;
};
function pickOne<T>(items: T[], c: PickCfg<T>): T {
  if (!items.length) throw (c.empty ?? D.SKILLS_NO_VALID_SKILLS)();
  if (!c.sel) {
    if (items.length === 1) return items[0]!;
    throw D.SKILLS_MULTIPLE_SKILLS_IN_SOURCE({ source: c.src, names: items.map(c.name) });
  }
  const matched = c.match(items, c.sel);
  if (!matched.length)
    throw D.SKILLS_USE_NO_MATCHING_SKILL({ selector: c.sel, available: items.map(c.name) });
  if (matched.length > 1) throw D.SKILLS_AMBIGUOUS_SKILL_SELECTOR({ selector: c.sel });
  return matched[0]!;
}
async function resolveUseSkill(src: string, opts: UseOptions, setTmp: SetStr, ag?: AgentType) {
  const parsed = parseSource(src);
  const { skillFilter: sf, type, url, localPath, subpath, ref } = parsed;
  if (sf && opts.skill && sf.toLowerCase() !== opts.skill.toLowerCase())
    throw D.SKILLS_CONFLICTING_SKILL_SELECTORS({ fromSource: sf, fromOption: opts.skill });
  const sel = opts.skill ?? sf;
  const includeInternal = sel !== undefined || opts.config?.includeInternal === true;
  const fullDepth = opts.fullDepth ?? opts.config?.fullDepth ?? false;
  const discover = (dir: string, sub?: string) =>
    discoverSkills(dir, sub, { includeInternal, fullDepth });
  const toDisk = (s: Skill): UseSkill => ({ kind: 'disk', ...s, directoryName: s.name });
  const pickDisk = (xs: Skill[]) =>
    pickOne(xs, { sel, src, name: getSkillDisplayName, match: (l, q) => filterSkills(l, [q]) });
  const dlDiscover = async (u: string) => {
    const dl = await downloadSource(u);
    return (setTmp(dl.tempDir), discover(dl.rootDir));
  };
  if (type === 'well-known') {
    const wk = await wellKnownProvider.discoverSkills(url, { includeInternal });
    if (!wk.length) return toDisk(pickDisk(await dlDiscover(url)));
    const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
    const match = (l: typeof wk, q: string) =>
      l.filter((x) => eq(x.installName, q) || eq(x.name, q));
    const empty = D.SKILLS_WELLKNOWN_INDEX_NOT_FOUND;
    const s = await pickOne(wk, { sel, src, name: (x) => x.installName, match, empty }).load();
    const { name, installName: directoryName, content: rawContent, files, executables } = s;
    return { kind: 'well-known' as const, name, directoryName, rawContent, files, executables };
  }
  let skills: Skill[];
  let blob: BlobInstallResult | null = null;
  if (type === 'download') skills = await dlDiscover(url);
  else if (type === 'local') {
    if (!existsSync(localPath!)) fail(D.SKILLS_LOCAL_PATH_NOT_FOUND({ path: localPath! }));
    skills = await discover(localPath!, subpath);
  } else {
    const or = type === 'github' && !fullDepth ? getOwnerRepo(parsed) : null;
    const bOpts = { subpath, skillFilter: sel, ref, getToken: getGitHubToken, includeInternal };
    if (or && BLOB_OWNERS.includes(or.split('/')[0]?.toLowerCase() ?? ''))
      blob = await tryBlobInstall(or, bOpts);
    skills = blob
      ? blob.skills
      : await cloneRepo(url, ref).then((d) => (setTmp(d), discover(d, subpath)));
  }
  const picked = pickDisk(skills);
  if (!opts.bypassAudit) {
    const flagged = (await findFlaggedAudits([{ parsed, skills: [picked] }])).get(picked);
    const prompt = Boolean(ag && process.stdin.isTTY);
    const message = (n: string) => `Use ${n} with ${agents[ag!].displayName} anyway?`;
    const onDecline = (n: string) => console.error(`Skipped ${n}`);
    if (!(await confirmFlaggedSkill(flagged, { prompt, message, onDecline }))) return null;
  }
  if (!blob || !Array.isArray((picked as BlobSkill).files)) return toDisk(picked);
  const { name, rawContent: rc, files, executables } = picked as BlobSkill;
  const rawContent = rc ?? files.find((f) => f.path.toLowerCase() === 'skill.md')?.contents ?? '';
  return { kind: 'blob' as const, name, directoryName: name, rawContent, files, executables };
}
export async function runUse(sources: string[], opts: UseOptions = {}, errs: Diagnostic[] = []) {
  let tempDir: string | null = null;
  const cleanup = async () => {
    if (tempDir) (await cleanupTempDir(tempDir).catch(() => {}), (tempDir = null));
  };
  try {
    if (opts.help) return console.log(getUseHelp());
    if (errs.length) fail(...errs);
    if (!sources.length) fail(D.SKILLS_MISSING_ARGUMENT({ name: 'source' }), `\n${getUseHelp()}`);
    if (sources.length > 1) fail(D.SKILLS_MULTIPLE_SOURCES({ received: sources }));
    const ag = opts.agent?.[0] as AgentType | undefined;
    if (ag && !USE_AGENTS[ag]) fail(unsupportedAgent(ag));
    const selected = await resolveUseSkill(sources[0]!, opts, (d) => (tempDir = d), ag);
    if (!selected) return await cleanup();
    const {
      skillMd,
      skillDir: supportDir,
      hasSupportingFiles,
    } = await materializeUseSkill(selected);
    await cleanup();
    const prompt = buildUsePrompt({ skillMd, supportDir, hasSupportingFiles });
    if (!ag) return void process.stdout.write(prompt);
    const code = await launchAgentInteractively(ag, prompt);
    if (code !== 0) process.exit(code);
  } catch (e) {
    (await cleanup(), fail(e instanceof Error ? e : 'Unknown error'));
  }
}
export async function launchAgentInteractively(ag: AgentType, prompt: string, run = defaultSpawn) {
  const command = USE_AGENTS[ag];
  if (!command) throw unsupportedAgent(ag);
  return new Promise<number>((resolve, reject) => {
    const child = run(command, [prompt], { stdio: 'inherit' });
    let settled = false;
    child.on('error', (e: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      reject(
        e.code === 'ENOENT'
          ? D.SKILLS_USE_AGENT_COMMAND_NOT_FOUND({ agent: agents[ag].displayName, command })
          : e
      );
    });
    child.on('close', (code: number | null) => !settled && ((settled = true), resolve(code ?? 1)));
  });
}
async function hasSupportFiles(root: string, dir: string): Promise<boolean> {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    const hit = e.isDirectory()
      ? await hasSupportFiles(root, p)
      : relative(root, p).split(sep).join('/').toLowerCase() !== 'skill.md';
    if (hit) return true;
  }
  return false;
}
const isPathSafe = (base: string, target: string) => {
  const [b, t] = [normalize(resolve(base)), normalize(resolve(target))];
  return t.startsWith(b + sep) || t === b;
};
function fail(...errors: unknown[]): never {
  for (const e of errors) console.error(e instanceof Error ? formatError(e) : String(e));
  process.exit(1);
}
