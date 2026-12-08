import { readFile, realpath } from 'fs/promises';
import { join, dirname, resolve, normalize, sep } from 'path';
import { sanitizeMetadata } from './sanitize.ts';

/**
 * Check if a path is contained within a base directory.
 * Prevents path traversal attacks via `..` segments or absolute paths.
 */
function isContainedIn(targetPath: string, basePath: string): boolean {
  const normalizedBase = normalize(resolve(basePath));
  const normalizedTarget = normalize(resolve(targetPath));
  const prefix = normalizedBase.endsWith(sep) ? normalizedBase : normalizedBase + sep;
  return normalizedTarget.startsWith(prefix) || normalizedTarget === normalizedBase;
}

async function readContainedFile(basePath: string, relativePath: string): Promise<string | null> {
  const realBase = await realpath(basePath).catch(() => null);
  if (!realBase) return null;
  const targetPath = join(basePath, relativePath);
  const realTarget = await realpath(targetPath).catch(() => null);
  if (!realTarget || !isContainedIn(realTarget, realBase)) return null;
  return readFile(realTarget, 'utf-8');
}

/**
 * Validate that a relative path follows Claude Code conventions.
 * Paths must start with './' per the plugin manifest spec.
 */
function isValidRelativePath(path: string): boolean {
  return path.startsWith('./');
}

/**
 * Plugin manifest types
 */
interface PluginManifest {
  skills?: string[];
  /** Optional name for grouping skills (e.g., "document-skills") */
  name?: string;
}

interface PluginManifestEntry extends PluginManifest {
  source?: string | { source: string; repo?: string };
}

interface MarketplaceManifest {
  metadata?: { pluginRoot?: string };
  plugins?: PluginManifestEntry[];
}

/**
 * Visit every local plugin declared in marketplace.json (multi-plugin catalog)
 * and then plugin.json (single plugin at root). Remote sources and plugin
 * directories outside `basePath` are skipped; a missing or invalid manifest
 * stops that manifest only.
 */
async function forEachLocalPlugin(
  basePath: string,
  visit: (pluginBase: string, plugin: PluginManifest) => void
): Promise<void> {
  try {
    const content = await readContainedFile(basePath, '.claude-plugin/marketplace.json');
    if (content === null) throw new Error('outside base');
    const manifest: MarketplaceManifest = JSON.parse(content);
    const pluginRoot = manifest.metadata?.pluginRoot;

    // Validate pluginRoot starts with './' if provided (per Claude Code convention)
    if (pluginRoot === undefined || isValidRelativePath(pluginRoot)) {
      for (const plugin of manifest.plugins ?? []) {
        // Skip remote sources (object with source/repo) - only handle local string paths
        if (typeof plugin.source !== 'string' && plugin.source !== undefined) continue;

        // Validate source starts with './' if provided (per Claude Code convention)
        if (plugin.source !== undefined && !isValidRelativePath(plugin.source)) continue;

        const pluginBase = join(basePath, pluginRoot ?? '', plugin.source ?? '');
        // Security: a plugin directory must stay inside basePath
        if (isContainedIn(pluginBase, basePath)) visit(pluginBase, plugin);
      }
    }
  } catch {
    // File doesn't exist or invalid JSON
  }

  try {
    const content = await readContainedFile(basePath, '.claude-plugin/plugin.json');
    if (content !== null) visit(basePath, JSON.parse(content) as PluginManifest);
  } catch {
    // File doesn't exist or invalid JSON
  }
}

/**
 * Extract skill search directories from plugin manifests.
 * Only resolves local paths - remote sources are skipped.
 *
 * Returns directories that CONTAIN skills (to be searched for child SKILL.md files).
 * For explicit skill paths in manifests, adds the parent directory so the
 * existing discovery loop finds them.
 */
export async function getPluginSkillPaths(basePath: string): Promise<string[]> {
  const searchDirs: string[] = [];

  await forEachLocalPlugin(basePath, (pluginBase, plugin) => {
    for (const skillPath of plugin.skills ?? []) {
      // Validate skill path starts with './' (per Claude Code convention)
      if (!isValidRelativePath(skillPath)) continue;

      const skillDir = dirname(join(pluginBase, skillPath));
      if (isContainedIn(skillDir, basePath)) searchDirs.push(skillDir);
    }
    // Always add conventional skills/ directory for discovery
    // (deduplication happens via seenNames in discoverSkills)
    searchDirs.push(join(pluginBase, 'skills'));
  });

  return searchDirs;
}

/**
 * Get a map of skill directory paths to plugin names from plugin manifests.
 * This allows grouping skills by their parent plugin.
 *
 * Returns Map<AbsolutePath, PluginName>
 */
export async function getPluginGroupings(basePath: string): Promise<Map<string, string>> {
  const groupings = new Map<string, string>();

  await forEachLocalPlugin(basePath, (pluginBase, plugin) => {
    if (!plugin.name) return;
    // The name is rendered as a group header and persisted in the lock, so
    // store the display-safe form rather than raw manifest text.
    const name = sanitizeMetadata(plugin.name);
    if (!name) return;
    for (const skillPath of plugin.skills ?? []) {
      // Validate skill path starts with './' (per Claude Code convention)
      if (!isValidRelativePath(skillPath)) continue;

      const skillDir = join(pluginBase, skillPath);
      // Store absolute path as key for reliable matching
      if (isContainedIn(skillDir, basePath)) groupings.set(resolve(skillDir), name);
    }
  });

  return groupings;
}
