import { homedir } from 'os';
import { sep } from 'path';

export function shortenPath(fullPath: string, cwd: string): string {
  const home = homedir();
  if (fullPath === home || fullPath.startsWith(home + sep))
    return '~' + fullPath.slice(home.length);
  if (fullPath === cwd || fullPath.startsWith(cwd + sep)) return '.' + fullPath.slice(cwd.length);
  return fullPath;
}

export function formatList(items: string[], maxShow: number = 5): string {
  return items.length <= maxShow
    ? items.join(', ')
    : `${items.slice(0, maxShow).join(', ')} +${items.length - maxShow} more`;
}

export function kebabToTitle(name: string): string {
  return name
    .split('-')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}
