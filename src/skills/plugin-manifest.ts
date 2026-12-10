import { readFile, realpath } from 'fs/promises';
import { join, normalize, resolve, sep } from 'path';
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
 * Each entry in a manifest's `skills` array is a directory containing
 * `<name>/SKILL.md` subfolders or a folder holding `SKILL.md` directly,
 * so it is added directly alongside the conventional `skills/` directory.
 */
export async function getPluginSkillPaths(basePath: string): Promise<string[]> {
  const searchDirs: string[] = [];
  await forEachLocalPlugin(basePath, (pluginBase, plugin) => {
    for (const skillPath of plugin.skills ?? []) {
      if (!isValidRelativePath(skillPath)) continue;
      const skillDir = join(pluginBase, skillPath);
      if (isContainedIn(skillDir, basePath)) {
        searchDirs.push(skillDir);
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
