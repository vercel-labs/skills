import { readFile, realpath, stat } from 'fs/promises';
import { dirname, join, normalize, resolve, sep } from 'path';
import { sanitizeMetadata } from './sanitize.ts';

/**
 * Check if a path is contained within a base directory.
 * Prevents path traversal attacks via `..` segments or absolute paths.
 */
function isContainedIn(targetPath: string, basePath: string): boolean {
  const normalizedBase = normalize(resolve(basePath));
  const normalizedTarget = normalize(resolve(targetPath));
  const prefix = normalizedBase.endsWith(sep) ? normalizedBase : normalizedBase + sep;
  return normalizedTarget === normalizedBase || normalizedTarget.startsWith(prefix);
}

async function readContainedJson<T>(basePath: string, relativePath: string): Promise<T | null> {
  try {
    const [realBase, realTarget] = await Promise.all([
      realpath(basePath),
      realpath(join(basePath, relativePath)),
    ]);
    if (!isContainedIn(realTarget, realBase)) return null;
    return JSON.parse(await readFile(realTarget, 'utf-8')) as T;
  } catch {
    return null;
  }
}

/** Per the Claude Code plugin manifest spec, local relative paths must start with `./`. */
function isValidRelativePath(path: string): boolean {
  return path.startsWith('./');
}

interface PluginManifest {
  skills?: string[];
  /** Optional name for grouping skills (e.g., "document-skills") */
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

async function hasSkillMd(dir: string): Promise<boolean> {
  try {
    return (await stat(join(dir, 'SKILL.md'))).isFile();
  } catch {
    return false;
  }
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
    if (await hasSkillMd(dir)) return null;

    const manifest = await readContainedJson<PluginManifest>(dir, '.claude-plugin/plugin.json');
    if (typeof manifest?.name === 'string' && manifest.name.trim()) {
      return { root: dir, name: manifest.name };
    }
  }

  return null;
}

/**
 * Visit every local plugin declared in `marketplace.json` (multi-plugin catalog)
 * and `plugin.json` (single plugin at root). Remote sources and plugin directories
 * escaping `basePath` are skipped.
 */
async function forEachLocalPlugin(
  basePath: string,
  visit: (pluginBase: string, plugin: PluginManifest) => void
): Promise<void> {
  const marketplace = await readContainedJson<MarketplaceManifest>(
    basePath,
    '.claude-plugin/marketplace.json'
  );
  const pluginRoot = marketplace?.metadata?.pluginRoot;
  if (marketplace && (pluginRoot === undefined || isValidRelativePath(pluginRoot))) {
    for (const plugin of marketplace.plugins ?? []) {
      // Only handle local `./` paths; skip remote source objects.
      if (
        plugin.source !== undefined &&
        (typeof plugin.source !== 'string' || !isValidRelativePath(plugin.source))
      ) {
        continue;
      }
      const pluginBase = join(basePath, pluginRoot ?? '', plugin.source ?? '');
      if (isContainedIn(pluginBase, basePath)) {
        visit(pluginBase, plugin);
      }
    }
  }

  const singlePlugin = await readContainedJson<PluginManifest>(
    basePath,
    '.claude-plugin/plugin.json'
  );
  if (singlePlugin) {
    visit(basePath, singlePlugin);
  }
}

/**
 * Extract skill search directories from plugin manifests (local paths only).
 * For explicit skill paths in manifests, adds their parent directory so the
 * discovery loop finds them, plus the conventional `skills/` directory.
 */
export async function getPluginSkillPaths(basePath: string): Promise<string[]> {
  const searchDirs: string[] = [];
  await forEachLocalPlugin(basePath, (pluginBase, plugin) => {
    for (const skillPath of plugin.skills ?? []) {
      if (!isValidRelativePath(skillPath)) continue;
      const skillParentDir = dirname(join(pluginBase, skillPath));
      if (isContainedIn(skillParentDir, basePath)) {
        searchDirs.push(skillParentDir);
      }
    }
    searchDirs.push(join(pluginBase, 'skills'));
  });
  return searchDirs;
}

/** Map absolute skill directory paths declared in plugin manifests to their parent plugin name. */
export async function getPluginGroupings(basePath: string): Promise<Map<string, string>> {
  const groupings = new Map<string, string>();
  await forEachLocalPlugin(basePath, (pluginBase, plugin) => {
    if (typeof plugin.name !== 'string' || !plugin.name || !plugin.skills?.length) return;
    // The name is rendered as a group header and persisted in the lock, so
    // store the display-safe form rather than raw manifest text. Lazily sanitize
    // only once a valid local skill path is found.
    let name: string | undefined;
    for (const skillPath of plugin.skills) {
      if (!isValidRelativePath(skillPath)) continue;
      const skillDir = join(pluginBase, skillPath);
      if (isContainedIn(skillDir, basePath)) {
        if (name === undefined) {
          name = sanitizeMetadata(plugin.name);
          if (!name) return;
        }
        groupings.set(resolve(skillDir), name);
      }
    }
  });
  return groupings;
}
