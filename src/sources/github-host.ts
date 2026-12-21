const DEFAULT_GITHUB_HOST = 'github.com';

/** RFC 1123 hostname: dot-separated labels that never start or end with `-`. */
const VALID_HOSTNAME =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

/** Validated `GH_HOST` hostname, falling back to `github.com` to block URL/flag injection. */
export function getGitHubHost(): string {
  const configuredHost = process.env.GH_HOST?.trim();
  if (!configuredHost) return DEFAULT_GITHUB_HOST;

  try {
    const parsed = new URL(`https://${configuredHost}`);
    if (
      parsed.username ||
      parsed.password ||
      parsed.port ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash
    ) {
      return DEFAULT_GITHUB_HOST;
    }
    // Strip valid FQDN trailing dot.
    const hostname = parsed.hostname.replace(/\.$/, '');
    return VALID_HOSTNAME.test(hostname) ? hostname : DEFAULT_GITHUB_HOST;
  } catch {
    return DEFAULT_GITHUB_HOST;
  }
}

export function isGitHubHost(host: string): boolean {
  const normalizedHost = host.toLowerCase().replace(/\.$/, '');
  return normalizedHost === DEFAULT_GITHUB_HOST || normalizedHost === getGitHubHost().toLowerCase();
}
