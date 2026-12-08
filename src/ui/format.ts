import { homedir } from 'os';
import { sep } from 'path';
import { sanitizeMetadata } from '../skills/sanitize.ts';

/**
 * Shortens a path for display: replaces homedir with ~ and cwd with .
 * Only whole path segments match, so /Users/alex is not shortened under HOME=/Users/al.
 */
export function shortenPath(fullPath: string, cwd: string): string {
  const home = homedir();
  if (fullPath === home || fullPath.startsWith(home + sep)) {
    return '~' + fullPath.slice(home.length);
  }
  if (fullPath === cwd || fullPath.startsWith(cwd + sep)) {
    return '.' + fullPath.slice(cwd.length);
  }
  return fullPath;
}

/** Formats a list of items, truncating if too many. */
export function formatList(items: string[], maxShow: number = 5): string {
  if (items.length <= maxShow) {
    return items.join(', ');
  }
  const shown = items.slice(0, maxShow);
  const remaining = items.length - maxShow;
  return `${shown.join(', ')} +${remaining} more`;
}

/**
 * "kebab-case" -> "Kebab Case", for plugin group headers.
 * Plugin names come from manifests in installed repositories, so strip
 * terminal escapes before they reach the terminal.
 */
export function kebabToTitle(name: string): string {
  return sanitizeMetadata(name)
    .split('-')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}
