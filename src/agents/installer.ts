import * as fsp from 'fs/promises';
import { existsSync } from 'fs';
import { basename, dirname, extname, join, normalize, relative, resolve, sep } from 'path';
import { homedir, platform } from 'os';
import { stringify } from 'yaml';
import type { AgentType, Skill } from '../types.ts';
import type { WellKnownSkill } from '../sources/wellknown.ts';
import * as defs from './definitions.ts';
import { AGENTS_DIR, SKILLS_SUBDIR } from '../utils/constants.ts';
import { diagnostics, warn } from '../diagnostics.ts';
import { parseFrontmatter, setFrontmatterName } from '../skills/frontmatter.ts';
import { parseSkillMd } from '../skills/discovery.ts';
import { isAllowedLinkTarget, isExcluded, isExcludedPath, linkRoot } from '../skills/hash.ts';
import { sanitizeMetadata, sanitizeName } from '../skills/sanitize.ts';

export { sanitizeName };
export type InstallMode = 'symlink' | 'copy' | 'link';
type PathOpts = { global?: boolean; cwd?: string; eveSubagent?: string };
type InstallOpts = PathOpts & { mode?: InstallMode; createMissingAgentRoot?: boolean };
type InstallResult = {
  success: boolean;
  path: string;
  canonicalPath?: string;
  mode: InstallMode;
  symlinkFailed?: boolean;
  skipped?: boolean;
  skipReason?: 'missing-agent-project-directory';
  error?: string;
};
export interface InstalledSkill {
  name: string;
  description: string;
  path: string;
  canonicalPath: string;
  scope: 'project' | 'global';
  agents: AgentType[];
  metadata?: Record<string, unknown>;
  targets?: Array<{
    agent: AgentType;
    path: string;
    mode: 'symlink' | 'copy';
    canonicalPath?: string;
  }>;
}

const UNSAFE_NAME = 'Invalid skill name: potential path traversal detected';
const SKIP_LINK = {
  broken: diagnostics.SKILLS_BROKEN_SYMLINK,
  outside: diagnostics.SKILLS_SYMLINK_OUTSIDE_SKILL,
};
const T = () => true,
  F = () => false,
  N = () => null;
const isSkillMd = (p: string) => basename(p).toLowerCase() === 'skill.md';
const existsAsync = (p: string) => fsp.access(p).then(T, F);
const statAsync = (p: string) => fsp.stat(p).catch(N);
const realOrSelf = (p: string) => fsp.realpath(p).catch(() => p);
const isPathSafe = (base: string, target: string): boolean => {
  const b = normalize(resolve(base)),
    t = normalize(resolve(target));
  return t.startsWith(b + sep) || t === b;
};

export const pathsOverlap = (a: string, b: string): boolean => isPathSafe(a, b) || isPathSafe(b, a);
export function shouldSkipProjectAgentDir(
  a: AgentType,
  g: boolean,
  cwd: string,
  create: boolean
): boolean {
  return (
    !g &&
    !defs.isUniversalAgent(a) &&
    !create &&
    !defs.agents[a].createProjectSkillsDirByDefault &&
    !existsSync(join(cwd, defs.agents[a].skillsDir.split('/')[0]!))
  );
}
export async function isDirEntryOrSymlinkToDir(
  e: { isDirectory(): boolean; isSymbolicLink(): boolean },
  p: string
): Promise<boolean> {
  return e.isDirectory() || (e.isSymbolicLink() && !!(await statAsync(p))?.isDirectory());
}
export const getCanonicalSkillsDir = (global: boolean, cwd?: string): string =>
  join(global ? homedir() : cwd || process.cwd(), AGENTS_DIR, SKILLS_SUBDIR);
export const getEveSubagentSkillsDir = (sub: string, cwd?: string): string =>
  join(cwd || process.cwd(), defs.EVE_SUBAGENTS_DIR, sanitizeName(sub), 'skills');
export function getAgentBaseDir(a: AgentType, g: boolean, cwd?: string, eveSub?: string): string {
  if (g ? defs.readsCanonicalGlobally(a) : defs.isUniversalAgent(a))
    return getCanonicalSkillsDir(g, cwd);
  if (a === 'eve' && eveSub) return getEveSubagentSkillsDir(eveSub, cwd);
  const ag = defs.agents[a];
  return g && ag.globalSkillsDir !== undefined
    ? ag.globalSkillsDir
    : join(g ? homedir() : cwd || process.cwd(), ag.skillsDir);
}
const baseFor = (a: AgentType, o: PathOpts) =>
  getAgentBaseDir(a, o.global ?? false, o.cwd, o.eveSubagent);

export async function findCategoryDirSkills(path: string): Promise<string[]> {
  if (!(await fsp.lstat(path).catch(N))?.isDirectory() || existsSync(join(path, 'SKILL.md')))
    return [];
  return (await fsp.readdir(path).catch(() => [])).filter((n) =>
    existsSync(join(path, n, 'SKILL.md'))
  );
}
async function assertNotCategoryDir(path: string): Promise<void> {
  const skills = await findCategoryDirSkills(path);
  if (skills.length) throw diagnostics.SKILLS_CATEGORY_DIR_CONFLICT({ path, skills });
}
async function cleanAndCreateDir(path: string): Promise<void> {
  await assertNotCategoryDir(path);
  await fsp.rm(path, { recursive: true, force: true }).catch(N);
  await fsp.mkdir(path, { recursive: true });
}
export async function resolveParentSymlinks(path: string): Promise<string> {
  const r = resolve(path),
    realDir = await fsp.realpath(dirname(r)).catch(N);
  return realDir ? join(realDir, basename(r)) : r;
}
async function hasDirSymlink(path: string, ref: string): Promise<boolean> {
  for (let d = resolve(path); !isPathSafe(d, ref); d = dirname(d)) {
    if ((await fsp.lstat(d)).isSymbolicLink()) return true;
    if (dirname(d) === d) break;
  }
  return false;
}
async function createSymlink(target: string, linkPath: string): Promise<boolean> {
  try {
    const resTarget = resolve(target);
    const [rt, rl] = await Promise.all([realOrSelf(resTarget), realOrSelf(resolve(linkPath))]);
    if (
      rt === rl ||
      (await resolveParentSymlinks(target)) === (await resolveParentSymlinks(linkPath))
    )
      return true;
    await assertNotCategoryDir(linkPath);
    const st = await fsp
      .lstat(linkPath)
      .catch((e: { code?: string }) => (e?.code === 'ELOOP' ? 'eloop' : null));
    if (st === 'eloop') await fsp.rm(linkPath, { force: true }).catch(N);
    else if (st)
      await fsp.rm(linkPath, st.isSymbolicLink() ? undefined : { recursive: true }).catch(N);
    const dir = dirname(linkPath);
    await fsp.mkdir(dir, { recursive: true });
    const type = platform() === 'win32' ? 'junction' : undefined;
    await fsp.symlink(type ? resTarget : relative(await realOrSelf(dir), target), linkPath, type);
    return true;
  } catch (err) {
    if (diagnostics.SKILLS_CATEGORY_DIR_CONFLICT.is(err)) throw err;
    return false;
  }
}

const fail = (path: string, mode: InstallMode, err: unknown): InstallResult => ({
  success: false,
  path,
  mode,
  error: typeof err === 'string' ? err : err instanceof Error ? err.message : 'Unknown error',
});
const noGlobal = (a: AgentType, m: InstallMode) =>
  fail('', m, `${defs.agents[a].displayName} does not support global skill installation`);

async function installForAgent(
  rawName: string,
  source: { writeTo(dir: string): Promise<void>; path?: string },
  a: AgentType,
  opts: InstallOpts
): Promise<InstallResult> {
  const g = opts.global ?? false,
    cwd = opts.cwd || process.cwd(),
    m = opts.mode ?? 'symlink';
  if (g && defs.agents[a].globalSkillsDir === undefined) return noGlobal(a, m);
  const name = sanitizeName(rawName),
    base = getAgentBaseDir(a, g, cwd, opts.eveSubagent);
  const agentDir = join(base, name);
  const canonBase = a === 'eve' && m === 'symlink' ? base : getCanonicalSkillsDir(g, cwd);
  const canonDir = join(canonBase, name);
  if (!isPathSafe(canonBase, canonDir) || !isPathSafe(base, agentDir))
    return fail(agentDir, m, UNSAFE_NAME);

  const canon = {
    success: true,
    path: canonDir,
    canonicalPath: canonDir,
    mode: source.path ? m : ('symlink' as const),
  };
  const skipped = { skipped: true, skipReason: 'missing-agent-project-directory' } as const;
  try {
    if (source.path && pathsOverlap(source.path, agentDir))
      return { success: true, path: agentDir, mode: m, skipped: true };
    const skips = () => shouldSkipProjectAgentDir(a, g, cwd, opts.createMissingAgentRoot ?? false);
    if (m === 'copy') {
      if (skips()) return { success: true, path: agentDir, mode: 'copy', ...skipped };
      await source.writeTo(agentDir);
      return { success: true, path: agentDir, mode: 'copy' };
    }
    const srcIsCanon = !!source.path && resolve(source.path) === resolve(canonDir);
    if (source.path && !srcIsCanon && pathsOverlap(source.path, canonDir))
      return { ...canon, skipped: true };
    const readsCanon = g && defs.readsCanonicalGlobally(a);
    if (!srcIsCanon) await assertNotCategoryDir(canonDir);
    if (!readsCanon && !skips()) await assertNotCategoryDir(agentDir);
    if (!srcIsCanon) {
      if (!(m === 'link' && !!source.path && (await createSymlink(source.path, canonDir))))
        await source.writeTo(canonDir);
    }
    if (readsCanon) return canon;
    if (skips()) return { ...canon, ...skipped };
    if (await createSymlink(canonDir, agentDir)) return { ...canon, path: agentDir };
    await source.writeTo(agentDir);
    return { ...canon, path: agentDir, symlinkFailed: true };
  } catch (err) {
    return fail(agentDir, m, err);
  }
}

export const installSkillForAgent = (
  skill: Skill,
  a: AgentType,
  opts: InstallOpts = {}
): Promise<InstallResult> =>
  installForAgent(
    skill.name || basename(skill.path),
    {
      path: skill.path,
      writeTo: async (dir) => {
        await assertSkillMdCopyable(skill.path);
        await cleanAndCreateDir(dir);
        await copyDirectory(skill.path, dir, a);
      },
    },
    a,
    opts
  );

export async function setInstalledSkillName(path: string, name: string): Promise<void> {
  const st = await fsp.lstat(path).catch(N);
  if (!st || st.isSymbolicLink()) return;
  const file = st.isDirectory() ? join(path, 'SKILL.md') : path;
  if (!(await fsp.lstat(file).catch(N))?.isFile()) return;
  const raw = await fsp.readFile(file, 'utf-8');
  const renamed = setFrontmatterName(raw, name);
  if (renamed !== raw) await fsp.writeFile(file, renamed, 'utf-8');
}

function stripIgnoredEveFrontmatter(raw: string): string {
  const { data, content } = parseFrontmatter(raw);
  const eve: Record<string, unknown> = {};
  for (const k of ['name', 'description', 'license'] as const)
    if (typeof data[k] === 'string') eve[k] = data[k];
  if (data.compatibility !== undefined) eve.compatibility = data.compatibility;
  if (typeof data.version === 'string' || typeof data.version === 'number')
    eve.version = data.version;
  if (data.metadata && typeof data.metadata === 'object' && !Array.isArray(data.metadata))
    eve.metadata = data.metadata;
  const body = content.replace(/^\r?\n/u, '');
  return Object.keys(eve).length ? `---\n${stringify(eve).trimEnd()}\n---\n${body}` : body;
}

async function linkVerdict(root: string, p: string): Promise<'copy' | 'broken' | 'outside'> {
  const real = await fsp.realpath(p).catch(N);
  return !real ? 'broken' : isAllowedLinkTarget(root, real) ? 'copy' : 'outside';
}
async function assertSkillMdCopyable(skillDir: string): Promise<void> {
  const md = join(skillDir, 'SKILL.md');
  const err = (reason: string) => diagnostics.SKILLS_SKILL_MD_NOT_COPYABLE({ reason });
  const entry = await fsp.lstat(md).catch(N);
  if (!entry) throw err('SKILL.md is missing');
  if (!entry.isSymbolicLink()) return;
  const v = await linkVerdict(await linkRoot(skillDir), md);
  if (v === 'broken') throw err('SKILL.md is a broken symlink');
  if (v === 'outside')
    throw err(
      `SKILL.md is a symlink to ${sanitizeMetadata(await fsp.readlink(md))} outside the skill directory`
    );
}

export async function copyDirectory(
  src: string,
  dest: string,
  agentType?: AgentType,
  ctx?: { root: string; ancestors: ReadonlySet<string> }
): Promise<void> {
  const realSrc = await fsp.realpath(src),
    root = ctx?.root ?? (await linkRoot(src));
  if (ctx?.ancestors.has(realSrc)) return warn(diagnostics.SKILLS_SYMLINK_CYCLE({ path: src }));
  const ancestors = new Set(ctx?.ancestors).add(realSrc);
  await fsp.mkdir(dest, { recursive: true });
  await Promise.all(
    (await fsp.readdir(src, { withFileTypes: true }))
      .filter((e) => !isExcluded(e.name, e.isDirectory()))
      .map(async (e) => {
        const sp = join(src, e.name),
          dp = join(dest, e.name);
        let isDir = e.isDirectory();
        if (e.isSymbolicLink()) {
          const v = await linkVerdict(root, sp);
          if (v !== 'copy') return warn(SKIP_LINK[v]({ path: sp }));
          isDir = (await fsp.stat(sp)).isDirectory();
          if (isDir && isExcluded(e.name, true)) return;
        }
        if (isDir) return copyDirectory(sp, dp, agentType, { root, ancestors });
        if (agentType === 'eve' && isSkillMd(e.name)) {
          return fsp.writeFile(dp, stripIgnoredEveFrontmatter(await fsp.readFile(sp, 'utf-8')));
        }
        await fsp.cp(sp, dp, { dereference: true });
        await fsp.chmod(dp, (await fsp.stat(sp)).mode & 0o777);
      })
  );
}

const safeJoin = (base: string, name: string): string => {
  const t = join(base, sanitizeName(name));
  if (!isPathSafe(base, t)) throw diagnostics.SKILLS_UNSAFE_SKILL_NAME();
  return t;
};
export async function isSkillInstalled(
  name: string,
  a: AgentType,
  opts: PathOpts = {}
): Promise<boolean> {
  if (opts.global && defs.agents[a].globalSkillsDir === undefined) return false;
  const base = baseFor(a, opts),
    dir = join(base, sanitizeName(name));
  return isPathSafe(base, dir) && existsAsync(dir);
}
export const getInstallPath = (name: string, a: AgentType, opts: PathOpts = {}): string =>
  safeJoin(baseFor(a, opts), name);
export const getCanonicalPath = (
  name: string,
  opts: PathOpts & { agent?: AgentType } = {}
): string =>
  safeJoin(
    opts.agent === 'eve'
      ? baseFor('eve', opts)
      : getCanonicalSkillsDir(opts.global ?? false, opts.cwd),
    name
  );

type SkillFile = readonly [path: string, content: string | Uint8Array];
const installFiles = (
  name: string,
  files: () => Iterable<SkillFile>,
  execs: ReadonlySet<string> | undefined,
  a: AgentType,
  opts: InstallOpts
) =>
  installForAgent(
    name,
    {
      writeTo: async (dir) => {
        await cleanAndCreateDir(dir);
        for (const [fp, content] of files()) {
          const full = join(dir, fp);
          if (!isPathSafe(dir, full)) continue;
          if (dirname(full) !== dir) await fsp.mkdir(dirname(full), { recursive: true });
          const strip = a === 'eve' && typeof content === 'string' && isSkillMd(fp);
          await fsp.writeFile(full, strip ? stripIgnoredEveFrontmatter(content) : content, {
            mode: execs?.has(fp) ? 0o755 : undefined,
          });
        }
      },
    },
    a,
    opts
  );

export const installWellKnownSkillForAgent = (
  s: WellKnownSkill,
  a: AgentType,
  opts: InstallOpts = {}
): Promise<InstallResult> => installFiles(s.installName, () => s.files, s.executables, a, opts);

export async function installBlobSkillForAgent(
  skill: {
    installName: string;
    files: Array<{ path: string; contents: string }>;
    executables?: ReadonlySet<string>;
  },
  a: AgentType,
  opts: InstallOpts = {}
): Promise<InstallResult> {
  if (a === 'eve' && !skill.files.some((f) => isSkillMd(f.path))) {
    const m = opts.mode ?? 'symlink';
    if (opts.global && defs.agents.eve.globalSkillsDir === undefined) return noGlobal(a, m);
    const base = baseFor(a, { ...opts, cwd: opts.cwd || process.cwd() });
    const flat = join(base, `${sanitizeName(skill.installName)}.md`);
    if (!isPathSafe(base, flat)) return fail(flat, m, UNSAFE_NAME);
    try {
      await fsp.mkdir(base, { recursive: true });
      await fsp.rm(flat, { recursive: true, force: true });
      const md = skill.files.find((f) => extname(f.path).toLowerCase() === '.md');
      await fsp.writeFile(flat, md ? stripIgnoredEveFrontmatter(md.contents) : '', 'utf-8');
      return { success: true, path: flat, mode: 'copy' };
    } catch (e) {
      return fail(flat, m, e);
    }
  }
  return installFiles(
    skill.installName,
    () =>
      skill.files.filter((f) => !isExcludedPath(f.path)).map((f) => [f.path, f.contents] as const),
    skill.executables,
    a,
    opts
  );
}

async function agentHasSkill(
  base: string,
  entryName: string,
  name: string,
  san: string
): Promise<boolean> {
  const slug = name
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[\/\\:\0]/g, '');
  for (const n of new Set([entryName, san, slug])) {
    const d = join(base, n);
    if (isPathSafe(base, d) && (await existsAsync(d))) return true;
  }
  for (const e of (await fsp.readdir(base, { withFileTypes: true }).catch(N)) ?? []) {
    const d = join(base, e.name),
      md = join(d, 'SKILL.md');
    if (!(await isDirEntryOrSymlinkToDir(e, d)) || !isPathSafe(base, d) || !(await statAsync(md)))
      continue;
    if ((await parseSkillMd(md, { includeInternal: true }).catch(N))?.name === name) return true;
  }
  return false;
}

export async function listInstalledSkills(
  opts: {
    global?: boolean;
    cwd?: string;
    agentFilter?: AgentType[];
    onSkillDirectory?: (path: string, name?: string) => void;
    includeDetails?: boolean;
  } = {}
): Promise<InstalledSkill[]> {
  const cwd = opts.cwd || process.cwd(),
    { agentFilter: flt, includeDetails: det } = opts;
  const map = new Map<string, InstalledSkill>();
  const scopes: Array<{ global: boolean; path: string; agentTypes?: AgentType[] }> = [];
  const addDir = (g: boolean, p: string, a: AgentType, onlyIfPresent = false) => {
    const ex = scopes.find((s) => s.path === p && s.global === g);
    if (ex) det && ex.agentTypes?.push(a);
    else if (!onlyIfPresent || existsSync(p)) scopes.push({ global: g, path: p, agentTypes: [a] });
  };
  const record = async (
    sk: Skill,
    path: string,
    scope: InstalledSkill['scope'],
    inst: AgentType[],
    readers: AgentType[],
    sym: boolean
  ) => {
    const k = `${scope}:${sk.name}`;
    let entry = map.get(k);
    if (!entry) {
      entry = {
        name: sk.name,
        description: sk.description,
        path,
        canonicalPath: path,
        scope,
        agents: [],
        ...(det && sk.metadata && { metadata: sk.metadata }),
      };
      map.set(k, entry);
    }
    for (const a of inst) if (!entry.agents.includes(a)) entry.agents.push(a);
    if (!det || !readers.length) return;
    const canonicalPath = sym ? await fsp.realpath(path).catch(() => undefined) : undefined;
    const targets = (entry.targets ??= []);
    for (const agent of readers) {
      if (!targets.some((t) => t.agent === agent && t.path === path)) {
        targets.push({
          agent,
          path,
          mode: sym ? 'symlink' : 'copy',
          ...(canonicalPath && { canonicalPath }),
        });
      }
    }
  };

  const detected = await defs.detectInstalledAgents(cwd);
  const toCheck = flt ? detected.filter((a) => flt.includes(a)) : detected;
  const rest = (Object.keys(defs.agents) as AgentType[]).filter(
    (a) => (!flt || flt.includes(a)) && !toCheck.includes(a)
  );
  const okGlobal = (a: AgentType, g: boolean) => !g || defs.agents[a].globalSkillsDir !== undefined;
  for (const g of opts.global === undefined ? [false, true] : [opts.global]) {
    scopes.push({ global: g, path: getCanonicalSkillsDir(g, cwd) });
    for (const a of [...toCheck, ...rest]) {
      const onlyPresent = !toCheck.includes(a);
      const dir = g ? defs.agents[a].globalSkillsDir : join(cwd, defs.agents[a].skillsDir);
      if (!dir) continue;
      addDir(g, dir, a, onlyPresent);
      if (!onlyPresent && a === 'eve' && !g) {
        for (const sub of defs.getEveSubagents(cwd))
          addDir(false, getEveSubagentSkillsDir(sub, cwd), a);
      }
    }
  }

  for (const s of scopes) {
    const entries = await fsp.readdir(s.path, { withFileTypes: true }).catch(N);
    if (!entries) continue;
    const canonDir = getCanonicalSkillsDir(s.global, cwd);
    const linked =
      det &&
      (s.agentTypes
        ? (await fsp.realpath(canonDir).catch(N)) ===
            (await fsp.realpath(s.path).catch(() => '')) && (await hasDirSymlink(s.path, canonDir))
        : await hasDirSymlink(s.path, s.global ? homedir() : cwd));
    for (const e of entries) {
      const dir = join(s.path, e.name),
        md = join(dir, 'SKILL.md');
      if (!(await isDirEntryOrSymlinkToDir(e, dir))) continue;
      if (!(await statAsync(md))) {
        opts.onSkillDirectory?.(dir);
        continue;
      }
      const skill = await parseSkillMd(md, { includeInternal: true });
      opts.onSkillDirectory?.(dir, skill?.name);
      if (!skill) continue;
      const sk = s.global ? 'global' : 'project',
        sym = e.isSymbolicLink() || !!linked;
      if (s.agentTypes) {
        await record(skill, dir, sk, [s.agentTypes[0]!], s.agentTypes, sym);
        continue;
      }
      const san = sanitizeName(skill.name),
        inst: AgentType[] = [];
      const readers =
        det && flt
          ? flt.filter((a) => okGlobal(a, s.global) && getAgentBaseDir(a, s.global, cwd) === s.path)
          : [];
      for (const a of toCheck) {
        if (!okGlobal(a, s.global)) continue;
        const base = getAgentBaseDir(a, s.global, cwd);
        if (await agentHasSkill(base, e.name, skill.name, san)) {
          inst.push(a);
          if (det && !flt && base === s.path) readers.push(a);
        }
      }
      await record(skill, dir, sk, inst, readers, sym);
    }
  }
  return Array.from(map.values());
}
