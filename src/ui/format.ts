import { homedir } from 'os';
import { sep } from 'path';
import { sanitizeMetadata } from '../skills/sanitize.ts';

/** Replace homedir with `~` and cwd with `.` on whole path-segment boundaries. */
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

/** Like `shortenPath`, but omits the leading `./` for project-relative paths (e.g. `.agents/skills`). */
export function formatDisplayPath(fullPath: string, cwd: string): string {
  const shortened = shortenPath(fullPath, cwd);
  return shortened.startsWith(`.${sep}`) ? shortened.slice(2) : shortened;
}

export function formatList(items: string[], maxShow: number = 5): string {
  if (items.length <= maxShow) {
    return items.join(', ');
  }
  return `${items.slice(0, maxShow).join(', ')} +${items.length - maxShow} more`;
}

export function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

/** Title-case plugin header name with terminal escapes stripped. */
export function kebabToTitle(name: string): string {
  return sanitizeMetadata(name)
    .split('-')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}
