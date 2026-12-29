import { readFile, realpath } from 'fs/promises';
import { join, normalize, resolve, sep } from 'path';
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
  skills?: string | string[];
  name?: string;
}

interface MarketplaceManifest {
  metadata?: { pluginRoot?: string };
  plugins?: Array<PluginManifest & { source?: string | { source: string; repo?: string } }>;
}

/** The manifest spec accepts one path or an array of paths. */
function declaredSkillPaths({ skills }: PluginManifest): string[] {
  return typeof skills === 'string' ? [skills] : (skills ?? []);
}

/** Visit local plugins in `marketplace.json` and `plugin.json`, skipping remote or out-of-root paths. */
async function forEachLocalPlugin(
  basePath: string,
  visit: (
    pluginBase: string,
    plugin: PluginManifest,
    isContained: (targetPath: string) => boolean
  ) => void
): Promise<void> {
  const isContained = createContainmentChecker(basePath);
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
      if (isContained(pluginBase)) {
        visit(pluginBase, plugin, isContained);
      }
    }
  }

  const singlePlugin = await readContainedJson<PluginManifest>(
    basePath,
    '.claude-plugin/plugin.json'
  );
  if (singlePlugin) {
    visit(basePath, singlePlugin, isContained);
  }
}

/** Local skill search paths declared in plugin manifests. */
export async function getPluginSkillPaths(basePath: string): Promise<string[]> {
  const searchDirs = new Set<string>();
  await forEachLocalPlugin(basePath, (pluginBase, plugin, isContained) => {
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

/** Map skill directory paths to the names of every plugin listing them, in manifest order. */
export async function getPluginGroupings(basePath: string): Promise<Map<string, string[]>> {
  const groupingSets = new Map<string, Set<string>>();
  await forEachLocalPlugin(basePath, (pluginBase, plugin, isContained) => {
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
