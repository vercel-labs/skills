const DEFAULT_HOST = 'github.com';
const VALID_HOST =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

export function getGitHubHost(): string {
  const host = process.env.GH_HOST?.trim();
  if (!host) return DEFAULT_HOST;
  try {
    const u = new URL(`https://${host}`);
    if (u.username || u.password || u.port || u.pathname !== '/' || u.search || u.hash)
      return DEFAULT_HOST;
    const h = u.hostname.replace(/\.$/, '');
    return VALID_HOST.test(h) ? h : DEFAULT_HOST;
  } catch {
    return DEFAULT_HOST;
  }
}

export function isGitHubHost(host: string): boolean {
  const n = host.toLowerCase().replace(/\.$/, '');
  return n === DEFAULT_HOST || n === getGitHubHost().toLowerCase();
}
