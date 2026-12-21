import { readFile, realpath } from 'fs/promises';
import { join, normalize, resolve, sep } from 'path';
import { sanitizeMetadata } from './sanitize.ts';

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

/** Claude Code plugin manifest spec requires local paths to start with `./`. */
function isValidRelativePath(path: string): boolean {
  return path.startsWith('./');
}

interface PluginManifest {
  skills?: string[];
  name?: string;
}

interface MarketplaceManifest {
  metadata?: { pluginRoot?: string };
  plugins?: Array<PluginManifest & { source?: string | { source: string; repo?: string } }>;
}

/** Visit local plugins in `marketplace.json` and `plugin.json`, skipping remote or out-of-root paths. */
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

/** Local skill search paths declared in plugin manifests. */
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

/** Add a plugin name to a skill's group list unless it is already there. */
export function appendPluginName(names: string[], pluginName: string): void {
  if (!names.includes(pluginName)) names.push(pluginName);
}

/** Map skill directory paths to the names of every plugin listing them, in manifest order. */
export async function getPluginGroupings(basePath: string): Promise<Map<string, string[]>> {
  const groupings = new Map<string, string[]>();
  await forEachLocalPlugin(basePath, (pluginBase, plugin) => {
    if (typeof plugin.name !== 'string' || !plugin.name || !plugin.skills?.length) return;
    // Store terminal-safe plugin names once a valid local skill path exists.
    let name: string | undefined;
    for (const skillPath of plugin.skills) {
      if (!isValidRelativePath(skillPath)) continue;
      const skillDir = join(pluginBase, skillPath);
      if (isContainedIn(skillDir, basePath)) {
        if (name === undefined) {
          name = sanitizeMetadata(plugin.name);
          if (!name) return;
        }
        const key = resolve(skillDir);
        const names = groupings.get(key) ?? [];
        appendPluginName(names, name);
        groupings.set(key, names);
      }
    }
  });
  return groupings;
}
