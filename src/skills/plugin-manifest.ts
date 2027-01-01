import { readFile, realpath, stat } from 'fs/promises';
import { dirname, join, normalize, resolve, sep } from 'path';
import { sanitizeMetadata } from './sanitize.ts';

function createContainmentChecker(basePath: string): (targetPath: string) => boolean {
  const normalizedBase = normalize(resolve(basePath));
  const prefix = normalizedBase.endsWith(sep) ? normalizedBase : normalizedBase + sep;
  return (targetPath: string) => {
    const normalizedTarget = normalize(resolve(targetPath));
    return normalizedTarget === normalizedBase || normalizedTarget.startsWith(prefix);
  };
}

function isContainedIn(targetPath: string, basePath: string): boolean {
  return createContainmentChecker(basePath)(targetPath);
}

/** Plugin manifests at the root of a source. */
export const PLUGIN_MANIFEST_PATHS = [
  '.claude-plugin/marketplace.json',
  '.claude-plugin/plugin.json',
] as const;

type ManifestReader = (relativePath: string) => Promise<string | null>;

/** Read files under `basePath`; null for one that resolves outside it. */
export function containedFileReader(basePath: string): ManifestReader {
  return async (relativePath) => {
    const [realBase, realTarget] = await Promise.all([
      realpath(basePath),
      realpath(join(basePath, relativePath)),
    ]);
    return isContainedIn(realTarget, realBase) ? readFile(realTarget, 'utf-8') : null;
  };
}

async function readManifest<T>(read: ManifestReader, relativePath: string): Promise<T | null> {
  try {
    const content = await read(relativePath);
    return content === null ? null : (JSON.parse(content) as T);
  } catch {
    return null;
  }
}

/** Claude Code plugin manifest spec requires local paths to start with `./`. */
function isValidRelativePath(path: string): boolean {
  return path.startsWith('./');
}

interface PluginManifest {
  skills?: string | string[];
  name?: string;
}

interface MarketplaceManifest {
  metadata?: { pluginRoot?: string };
  plugins?: Array<PluginManifest & { source?: string | { source: string; repo?: string } }>;
}

export interface SkillsDirPlugin {
  /** Absolute path of the plugin folder. */
  root: string;
  /** Plugin name from the manifest, used as the install directory name. */
  name: string;
}

/**
 * Find the skills-dir plugin that owns a discovered skill.
 *
 * A skills-dir plugin is a folder with `.claude-plugin/plugin.json` and no
 * `SKILL.md` of its own; Claude Code loads it as `<name>@skills-dir` and every
 * `skills/<skill>/SKILL.md` inside it belongs to that plugin. A folder with a
 * root `SKILL.md` keeps the existing one-skill behavior.
 *
 * Only folders below `basePath` are considered: the source root is a plugin
 * repository, not a skills-dir plugin, so its skills keep installing as
 * individual skills.
 */
export async function findSkillsDirPlugin(
  skillDir: string,
  basePath: string
): Promise<SkillsDirPlugin | null> {
  const limit = resolve(basePath);
  let dir = resolve(skillDir);
  if (!isContainedIn(dir, limit)) return null;

  // Stop before the source root; it is a plugin repository, not a skills-dir plugin.
  while (dirname(dir) !== limit) {
    dir = dirname(dir);
    if (!isContainedIn(dir, limit)) return null;
    if ((await stat(join(dir, 'SKILL.md')).catch(() => null))?.isFile()) return null;

    const manifest = await readManifest<PluginManifest>(
      containedFileReader(dir),
      '.claude-plugin/plugin.json'
    );
    if (typeof manifest?.name === 'string' && manifest.name.trim()) {
      return { root: dir, name: manifest.name };
    }
  }

  return null;
}

/** The manifest spec accepts one path or an array of paths. */
function declaredSkillPaths({ skills }: PluginManifest): string[] {
  return typeof skills === 'string' ? [skills] : (skills ?? []);
}

/** Visit local plugins in `marketplace.json` and `plugin.json`, skipping remote or out-of-root paths. */
async function forEachLocalPlugin(
  basePath: string,
  read: ManifestReader,
  visit: (
    pluginBase: string,
    plugin: PluginManifest,
    isContained: (targetPath: string) => boolean
  ) => void
): Promise<void> {
  const isContained = createContainmentChecker(basePath);
  const [marketplacePath, pluginPath] = PLUGIN_MANIFEST_PATHS;
  const marketplace = await readManifest<MarketplaceManifest>(read, marketplacePath);
  const pluginRoot = marketplace?.metadata?.pluginRoot;
  if (marketplace && (pluginRoot === undefined || isValidRelativePath(pluginRoot))) {
    for (const plugin of marketplace.plugins ?? []) {
      const { source } = plugin;
      if (source !== undefined) {
        if (typeof source !== 'string') continue;
        // With a pluginRoot, the spec also accepts a bare folder name.
        const isBareName = pluginRoot !== undefined && /^[^./\\:][^/\\:]*$/.test(source);
        if (!isBareName && !isValidRelativePath(source)) continue;
      }
      const pluginBase = join(basePath, pluginRoot ?? '', source ?? '');
      if (isContained(pluginBase)) {
        visit(pluginBase, plugin, isContained);
      }
    }
  }

  const singlePlugin = await readManifest<PluginManifest>(read, pluginPath);
  if (singlePlugin) {
    visit(basePath, singlePlugin, isContained);
  }
}

/** Local skill search paths declared in plugin manifests. */
export async function getPluginSkillPaths(basePath: string): Promise<string[]> {
  const searchDirs = new Set<string>();
  const read = containedFileReader(basePath);
  await forEachLocalPlugin(basePath, read, (pluginBase, plugin, isContained) => {
    for (const skillPath of declaredSkillPaths(plugin)) {
      if (!isValidRelativePath(skillPath)) continue;
      const skillDir = join(pluginBase, skillPath);
      if (isContained(skillDir)) {
        searchDirs.add(skillDir);
      }
    }
    searchDirs.add(join(pluginBase, 'skills'));
  });
  return [...searchDirs];
}

/**
 * Map skill directory paths to the names of every plugin listing them, in manifest order.
 * Pass `read` when the manifests are not on disk under `basePath`.
 */
export async function getPluginGroupings(
  basePath: string,
  read: ManifestReader = containedFileReader(basePath)
): Promise<Map<string, string[]>> {
  const groupingSets = new Map<string, Set<string>>();
  await forEachLocalPlugin(basePath, read, (pluginBase, plugin, isContained) => {
    if (typeof plugin.name !== 'string' || !plugin.name || !plugin.skills?.length) return;
    // Store terminal-safe plugin names once a valid local skill path exists.
    let name: string | undefined;
    for (const skillPath of declaredSkillPaths(plugin)) {
      if (!isValidRelativePath(skillPath)) continue;
      const key = resolve(pluginBase, skillPath);
      if (isContained(key)) {
        if (name === undefined) {
          name = sanitizeMetadata(plugin.name);
          if (!name) return;
        }
        let names = groupingSets.get(key);
        if (!names) {
          names = new Set<string>();
          groupingSets.set(key, names);
        }
        names.add(name);
      }
    }
  });
  const groupings = new Map<string, string[]>();
  for (const [key, names] of groupingSets) {
    groupings.set(key, [...names]);
  }
  return groupings;
}
