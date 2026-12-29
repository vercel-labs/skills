import { lstat } from 'fs/promises';
import { dirname, join, relative, resolve } from 'path';
import { getGitHubToken, type SkillLockEntry } from '../../lock/global.ts';
import {
  containedFileReader,
  getPluginGroupings,
  PLUGIN_MANIFEST_PATHS,
} from '../../skills/plugin-manifest.ts';
import { fetchTreeFile, fetchTreeSkillFrontmatters, type RepoTree } from '../../sources/blob.ts';
import type { Skill } from '../../types.ts';
import { normalizeSkillPath, resolveTreeSkillPath } from './relocation.ts';

/** Plugin groups declared by the root manifests of a source. */
export interface PluginGroups {
  root: string;
  /** Plugin names by absolute skill directory, as returned by `getPluginGroupings`. */
  groupings: Map<string, string[]>;
  hasPath: (repoPath: string) => boolean | Promise<boolean>;
  /** Declared names of the grouped skills by directory; null for a skill that cannot be read. */
  groupedSkillNames: () => Promise<Map<string, string | null>>;
}

/** Unlike discovery, throw on manifests that are not valid JSON so they never look like missing ones. */
async function readGroupings(root: string, manifests: ReadonlyMap<string, string | null>) {
  for (const content of manifests.values()) JSON.parse(content ?? '');
  return getPluginGroupings(root, async (path) => manifests.get(path) ?? null);
}

/** Read plugin groups through the GitHub API. Null when a manifest exists but cannot be read. */
export async function fetchTreePluginGroups(
  source: string,
  tree: RepoTree,
  treePaths: ReadonlySet<string>
): Promise<PluginGroups | null> {
  const manifests = tree.tree.filter(({ path }) =>
    ['.claude-plugin', ...PLUGIN_MANIFEST_PATHS].includes(path.toLowerCase())
  );
  const isReadable = ({ path, type, mode }: (typeof manifests)[number]) =>
    path === path.toLowerCase() &&
    mode !== '120000' &&
    type === (path === '.claude-plugin' ? 'tree' : 'blob');
  if (!manifests.every(isReadable)) return null;

  // Any directory works, but the filesystem root would hide `..` segments that leave the repo.
  const root = resolve('/repo');
  try {
    const contents = await Promise.all(
      manifests
        .filter(({ type }) => type === 'blob')
        .map(async ({ path, sha }) => {
          const file = { path, blobSha: sha };
          return [path, await fetchTreeFile(source, tree.branch, file, getGitHubToken)] as const;
        })
    );
    const groupings = await readGroupings(root, new Map(contents));
    const allPaths = new Set(tree.tree.map(({ path }) => path));
    let names: Promise<Map<string, string | null>> | undefined;
    return {
      root,
      groupings,
      hasPath: (path) => allPaths.has(path),
      groupedSkillNames: () =>
        (names ??= fetchGroupedSkillNames(source, tree, treePaths, root, [...groupings.keys()])),
    };
  } catch {
    return null;
  }
}

async function fetchGroupedSkillNames(
  source: string,
  tree: RepoTree,
  treePaths: ReadonlySet<string>,
  root: string,
  skillDirs: string[]
): Promise<Map<string, string | null>> {
  const blobShas = new Map(tree.tree.map(({ path, sha }) => [path, sha]));
  const skills = skillDirs.flatMap((dir) => {
    const path = resolveTreeSkillPath(treePaths, join(relative(root, dir), 'SKILL.md'));
    return path ? [{ dir, path, blobSha: blobShas.get(path)! }] : [];
  });
  const frontmatters = await fetchTreeSkillFrontmatters(source, tree.branch, skills, {
    getToken: getGitHubToken,
  }).catch(() => []);
  return new Map(skills.map(({ dir }, index) => [dir, frontmatters[index]?.name ?? null]));
}

/** Read plugin groups from a clone. Null when a manifest exists but cannot be read. */
export async function readClonePluginGroups(
  root: string,
  discovered: Skill[]
): Promise<PluginGroups | null> {
  const hasPath = (path: string) =>
    lstat(join(root, path)).then(
      () => true,
      () => false
    );
  const read = containedFileReader(root);
  try {
    const manifests = new Map<string, string | null>();
    for (const path of PLUGIN_MANIFEST_PATHS) {
      if (await hasPath(path)) manifests.set(path, await read(path));
    }
    const names = new Map(discovered.map(({ path, name }) => [resolve(path), name]));
    return {
      root,
      groupings: await readGroupings(root, manifests),
      hasPath,
      groupedSkillNames: async () => names,
    };
  } catch {
    return null;
  }
}

/** The plugin group `add` would record for a locked skill now, or the recorded one when unsure. */
export async function currentPluginName(
  groups: PluginGroups | null,
  name: string,
  entry: SkillLockEntry,
  skillPath: string
): Promise<string | undefined> {
  if (!groups) return entry.pluginName;
  const skillDir = dirname(normalizeSkillPath(skillPath));
  const own = groups.groupings.get(resolve(groups.root, skillDir));
  if (own) return own[0];
  if (!entry.pluginName) return undefined;

  // `add` also takes the groups of same-named skills elsewhere in the source.
  const skillNames = await groups.groupedSkillNames();
  const copyGroups: string[] = [];
  for (const [dir, pluginNames] of groups.groupings) {
    const skillName = skillNames.get(dir);
    if (skillName === null) return entry.pluginName;
    if (skillName === (entry.skillName ?? name)) copyGroups.push(...pluginNames);
  }
  if (copyGroups.length > 0) {
    return copyGroups.includes(entry.pluginName) ? entry.pluginName : copyGroups[0];
  }

  // Installs from a tree URL are grouped by the manifest in that folder, but the lock does
  // not record the folder. Keep the group while a parent folder still has a manifest.
  const segments = skillDir === '.' ? [] : skillDir.split('/');
  for (let depth = segments.length; depth > 0; depth--) {
    const manifestDir = [...segments.slice(0, depth), '.claude-plugin'].join('/');
    if (await groups.hasPath(manifestDir)) return entry.pluginName;
  }
  return undefined;
}
