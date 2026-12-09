import { readdir, readFile, realpath, stat } from 'fs/promises';
import { basename, dirname, join, normalize, posix, relative, resolve, sep } from 'path';
import { AGENT_PROJECT_SKILL_DIRS } from '../agents/definitions.ts';
import { diagnostics as d, warn } from '../diagnostics.ts';
import { getLocalLockPath, readLocalLock } from '../lock/local.ts';
import { getSkillsShSearchDirs } from '../sources/skills-sh.ts';
import type { Skill } from '../types.ts';
import { DEFAULT_SKILL_CONTAINER_DEPTH } from '../utils/constants.ts';
import { parseFrontmatter } from './frontmatter.ts';
import { getPluginGroupings, getPluginSkillPaths } from './plugin-manifest.ts';
import { sanitizeMetadata, stripTerminalEscapes } from './sanitize.ts';

const SKIP = ['node_modules', '.git', 'dist', 'build', '__pycache__'];
const BASE_DIRS = 'skills skills/.curated skills/.experimental skills/.system'.split(' ');
const norm = (n: string) => n.toLowerCase().replace(/[\s_]+/g, '-');
const isRec = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
export type DiscoverSkillsOptions = {
  includeInternal?: boolean;
  fullDepth?: boolean;
  includeDuplicateNames?: boolean;
  knownSkillDirs?: string[];
};

export const shouldInstallInternalSkills = (): boolean =>
  process.env.INSTALL_INTERNAL_SKILLS === '1' || process.env.INSTALL_INTERNAL_SKILLS === 'true';
export const isInternalSkill = (m: unknown): boolean =>
  isRec(m) && (m.internal === true || m.internal === 'true' || m.internal === '1');
export const hasSkillMd = (dir: string): Promise<boolean> =>
  stat(join(dir, 'SKILL.md')).then(
    (s) => s.isFile(),
    () => false
  );
export const getSkillDisplayName = (s: Skill): string => s.name || basename(s.path);
export const isSkillGlob = (q: string): boolean => /[*?[\]{}]/.test(q) || /[!+@]\(/.test(q);
export const isSubpathSafe = (base: string, sub: string): boolean => {
  const [b, t] = [normalize(resolve(base)), normalize(resolve(join(base, sub)))];
  return t === b || t.startsWith(b + sep);
};
export async function parseSkillMd(
  mdPath: string,
  opts?: { includeInternal?: boolean }
): Promise<Skill | null> {
  const skip = (r: string) => (
    warn(
      d.SKILLS_SKILL_SKIPPED({ path: sanitizeMetadata(mdPath), reason: stripTerminalEscapes(r) })
    ),
    null
  );
  let content: string;
  let data: Record<string, unknown>;
  try {
    content = await readFile(mdPath, 'utf-8');
  } catch (e) {
    return skip(`failed to read file: ${(e as Error).message}`);
  }
  try {
    ({ data } = parseFrontmatter(content));
  } catch (e) {
    return skip(`YAML parse error: ${(e as Error).message}`);
  }
  const missing = (['name', 'description'] as const).filter((k) => !data[k]);
  if (missing.length) return skip(`missing required frontmatter field(s): ${missing.join(', ')}`);
  if (typeof data.name !== 'string' || typeof data.description !== 'string')
    return skip(
      `frontmatter "name" and "description" must be strings (got ${typeof data.name} and ${typeof data.description})`
    );
  const [name, description] = [sanitizeMetadata(data.name), sanitizeMetadata(data.description)];
  const empty = (['name', 'description'] as const).filter((_, i) => !(i ? description : name));
  if (empty.length) return skip(`empty required frontmatter field(s): ${empty.join(', ')}`);
  const metadata = isRec(data.metadata) ? data.metadata : undefined;
  return isInternalSkill(metadata) && !shouldInstallInternalSkills() && !opts?.includeInternal
    ? null
    : { name, description, path: dirname(mdPath), rawContent: content, metadata };
}
const findSkillDirs = async (dir: string, depth = 0, max = 5): Promise<string[]> => {
  if (depth > max) return [];
  const [has, entries] = await Promise.all([
    hasSkillMd(dir),
    readdir(dir, { withFileTypes: true }).catch(() => []),
  ]);
  const sub = await Promise.all(
    entries
      .filter((e) => e.isDirectory() && !SKIP.includes(e.name))
      .map((e) => findSkillDirs(join(dir, e.name), depth + 1, max))
  );
  return [...(has ? [dir] : []), ...sub.flat()];
};
export async function discoverSkills(
  basePath: string,
  subpath?: string,
  opts?: DiscoverSkillsOptions
): Promise<Skill[]> {
  if (subpath && !isSubpathSafe(basePath, subpath))
    throw d.SKILLS_SUBPATH_OUTSIDE_REPO({ subpath });
  const skills: Skill[] = [];
  const seen = new Set<string>();
  const parsedPaths = new Set<string>();
  const realBase = await realpath(basePath).catch(() => null);
  const inBase = (t: string) =>
    realBase !== null &&
    (t === realBase || t.startsWith(realBase.endsWith(sep) ? realBase : realBase + sep));
  let locked = new Set<string>();
  const realLock = await realpath(getLocalLockPath(basePath)).catch(() => null);
  if (realLock && inBase(realLock)) {
    try {
      locked = new Set(Object.keys((await readLocalLock(basePath)).skills).map(norm));
    } catch (err) {
      if (!d.SKILLS_INVALID_LOCAL_LOCK.is(err)) throw err;
    }
  }
  const searchPath = subpath ? join(basePath, subpath) : basePath;
  const groupings = await getPluginGroupings(searchPath);
  const parseAt = async (dir: string) => {
    const md = resolve(dir, 'SKILL.md');
    const real = await realpath(md).catch(() => null);
    if (!real || !inBase(real) || parsedPaths.has(real)) return null;
    parsedPaths.add(real);
    return parseSkillMd(md, opts);
  };
  const record = (s: Skill | null) => {
    if (!s || (!opts?.includeDuplicateNames && seen.has(s.name))) return false;
    if (locked.size) {
      const rel = relative(basePath, s.path).split(sep).join('/').replace(/\/+/g, '/');
      if (
        AGENT_PROJECT_SKILL_DIRS.some((x) => rel === x || rel.startsWith(`${x}/`)) &&
        (locked.has(norm(s.name)) || locked.has(norm(basename(s.path))))
      )
        return false;
    }
    const plugin = groupings.get(resolve(s.path));
    if (plugin !== undefined) s.pluginName = plugin;
    return (skills.push(s), seen.add(s.name), true);
  };
  if ((await hasSkillMd(searchPath)) && record(await parseAt(searchPath)) && !opts?.fullDepth)
    return skills;
  const deepDirs = new Set([
    ...[...BASE_DIRS, ...AGENT_PROJECT_SKILL_DIRS].map((x) => join(searchPath, x)),
    ...(await getSkillsShSearchDirs(searchPath)),
  ]);
  const priorityDirs = [searchPath, ...deepDirs, ...(await getPluginSkillPaths(searchPath))];
  const tryAdd = async (dir: string) =>
    (await hasSkillMd(dir)) ? (record(await parseAt(dir)), true) : false;
  const walk = async (dir: string, max: number, depth = 1): Promise<void> => {
    for (const e of await readdir(dir, { withFileTypes: true }).catch(() => []))
      if (
        e.isDirectory() &&
        !((await tryAdd(join(dir, e.name))) || depth >= max || SKIP.includes(e.name))
      )
        await walk(join(dir, e.name), max, depth + 1);
  };
  for (const dir of opts?.knownSkillDirs ?? []) {
    if (!realBase || !isSubpathSafe(basePath, dir)) continue;
    const real = await realpath(join(basePath, dir)).catch(() => null);
    if (real && inBase(real)) await tryAdd(join(basePath, dir));
  }
  for (const dir of priorityDirs)
    await walk(dir, deepDirs.has(dir) ? DEFAULT_SKILL_CONTAINER_DEPTH : 1);
  if (!skills.length || opts?.fullDepth)
    for (const dir of await findSkillDirs(searchPath)) record(await parseAt(dir));
  return skills;
}
export const filterSkills = (skills: Skill[], inputs: string[]): Skill[] => {
  const sel = new Set(
    inputs.flatMap((q) => {
      const exact = skills.filter((s) => getSkillDisplayName(s).toLowerCase() === q.toLowerCase());
      return exact.length ? exact : skills.filter((s) => norm(getSkillDisplayName(s)) === norm(q));
    })
  );
  return skills.filter((s) => sel.has(s));
};
export const matchSkillGlob = <T extends { metadata?: unknown }>(
  skills: T[],
  sel: string,
  namesOf: (s: T) => string[]
): T[] =>
  skills.filter(
    (s) =>
      (!isInternalSkill(s.metadata) || shouldInstallInternalSkills()) &&
      namesOf(s).some((n) => posix.matchesGlob(n.toLowerCase(), sel.toLowerCase()))
  );
export const filterSkillsForAdd = (skills: Skill[], selectors: string[]): Skill[] => {
  const sel = new Set(
    selectors.flatMap((q) => {
      const named = filterSkills(skills, [q]);
      return named.length || !isSkillGlob(q)
        ? named
        : matchSkillGlob(skills, q, (s) => [getSkillDisplayName(s)]);
    })
  );
  return skills.filter((s) => sel.has(s));
};
