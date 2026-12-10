export function normalizedHostname(hostname: string): string {
  return hostname
    .toLowerCase()
    .replace(/\.$/, '')
    .replace(/^www\./, '');
}

/** Public Gitea/Forgejo hosts whose bare `owner/repo` pages are repo pages, not packs. */
export function isGiteaHost(hostname: string): boolean {
  const host = normalizedHostname(hostname);
  return host === 'codeberg.org' || host.startsWith('gitea.');
}
