import { afterEach, describe, expect, it, vi } from 'vitest';
import { getGitHubHost, isGitHubHost } from './github-host.ts';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('getGitHubHost', () => {
  it('defaults to github.com', () => {
    vi.stubEnv('GH_HOST', '');
    expect(getGitHubHost()).toBe('github.com');
  });

  it.each(['github.example.com', 'ghe.internal', 'ghe', 'a-b.example.com'])(
    'accepts %j',
    (host) => {
      vi.stubEnv('GH_HOST', host);
      expect(getGitHubHost()).toBe(host);
    }
  );

  it.each([
    '-h.example.com',
    'example-.com',
    'ghe.-bad.com',
    'https://evil.com',
    'user@host',
    'user:pass@host',
    'host:8080',
    'host/path',
    'host?x=1',
    'host#frag',
    '[::1]',
    'bad host',
    `${'a'.repeat(64)}.com`,
  ])('falls back to github.com for %j', (host) => {
    vi.stubEnv('GH_HOST', host);
    expect(getGitHubHost()).toBe('github.com');
  });
});

describe('isGitHubHost', () => {
  it('matches github.com and the configured host case-insensitively', () => {
    vi.stubEnv('GH_HOST', 'ghe.internal');
    expect(isGitHubHost('GitHub.com')).toBe(true);
    expect(isGitHubHost('GHE.Internal')).toBe(true);
    expect(isGitHubHost('other.example.com')).toBe(false);
  });
});
