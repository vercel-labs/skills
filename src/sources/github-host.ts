const DEFAULT_GITHUB_HOST = 'github.com';

/** RFC 1123 hostname: dot-separated labels that never start or end with `-`. */
const VALID_HOSTNAME =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

/**
 * Return the GitHub host selected by the GitHub CLI.
 *
 * GH_HOST is expected to be a hostname, not a URL.
 * Invalid values fall back to github.com instead of being interpolated into
 * clone URLs or passed to `gh` as flags.
 */
export function getGitHubHost(): string {
  const configuredHost = process.env.GH_HOST?.trim();
  if (!configuredHost) {
    return DEFAULT_GITHUB_HOST;
  }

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
    // A single trailing dot is the valid fully qualified form of a hostname.
    const hostname = parsed.hostname.endsWith('.') ? parsed.hostname.slice(0, -1) : parsed.hostname;
    return VALID_HOSTNAME.test(hostname) ? hostname : DEFAULT_GITHUB_HOST;
  } catch {
    return DEFAULT_GITHUB_HOST;
  }
}

/** Whether a host is GitHub.com or the configured GitHub Enterprise host. */
export function isGitHubHost(host: string): boolean {
  const normalizedHost = host.toLowerCase().replace(/\.$/, '');
  return normalizedHost === DEFAULT_GITHUB_HOST || normalizedHost === getGitHubHost().toLowerCase();
}
