import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getRemoteHeadCommit } from '../src/sources/git.ts';
import { resetRepoTreeAuthState, tryBlobInstall } from '../src/sources/blob.ts';
import { WellKnownProvider } from '../src/sources/wellknown.ts';
import { fetchSources, releaseSource } from '../src/commands/add/pipeline.ts';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('networking & download optimizations', () => {
  it('probes all well-known index candidates in parallel while preserving priority order', async () => {
    const provider = new WellKnownProvider();
    let inFlight = 0;
    let maxInFlight = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 25));
      inFlight--;

      if (url === 'https://example.com/docs/.well-known/skills/index.json') {
        return Response.json({
          skills: [{ name: 'scoped-skill', description: 'Scoped', files: ['SKILL.md'] }],
        });
      }
      if (url === 'https://example.com/.well-known/agent-skills/index.json') {
        return Response.json({
          skills: [{ name: 'root-skill', description: 'Root', files: ['SKILL.md'] }],
        });
      }
      return new Response('Not Found', { status: 404 });
    });

    const index = await provider.fetchIndex('https://example.com/docs');
    expect(maxInFlight).toBe(4);
    // Root /.well-known/agent-skills has higher priority than scoped /.well-known/skills
    // in WELL_KNOWN_PATHS order (agent-skills before skills).
    expect(index?.resolvedWellKnownPath).toBe('.well-known/agent-skills');
    expect(index?.entries[0]?.name).toBe('root-skill');
  });

  it('resolves HEAD, branches, lightweight tags, and annotated tags via getRemoteHeadCommit', async () => {
    const repo = createTempDir('skills-ls-remote-');
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
        cwd: repo,
        encoding: 'utf8',
      }).trim();

    git('init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'README.md'), '# test\n');
    git('add', '.');
    git('commit', '-q', '-m', 'initial');
    const sha1 = git('rev-parse', 'HEAD');
    git('tag', 'v1.0.0');
    git('tag', '-a', 'v1.0.0-ann', '-m', 'annotated');

    git('checkout', '-q', '-b', 'feature');
    writeFileSync(join(repo, 'README.md'), '# feature\n');
    git('add', '.');
    git('commit', '-q', '-m', 'feature');
    const sha2 = git('rev-parse', 'HEAD');

    const repoUrl = pathToFileURL(repo).href;
    expect(await getRemoteHeadCommit(repoUrl)).toBe(sha2);
    expect(await getRemoteHeadCommit(repoUrl, 'main')).toBe(sha1);
    expect(await getRemoteHeadCommit(repoUrl, 'feature')).toBe(sha2);
    expect(await getRemoteHeadCommit(repoUrl, 'v1.0.0')).toBe(sha1);
    expect(await getRemoteHeadCommit(repoUrl, 'v1.0.0-ann')).toBe(sha1);
    expect(await getRemoteHeadCommit(repoUrl, 'nonexistent-ref')).toBeNull();
    expect(await getRemoteHeadCommit('ext::sh -c echo')).toBeNull();
    expect(await getRemoteHeadCommit('--upload-pack=evil')).toBeNull();
  });

  it('shares one clone across fetchSources requests for the same repo and ref-counts cleanup', async () => {
    const repo = createTempDir('skills-shared-clone-');
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
        cwd: repo,
        stdio: 'ignore',
      });
    git('init', '-q', '-b', 'main');
    for (const name of ['alpha', 'beta']) {
      const dir = join(repo, 'skills', name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name}\n---\n`);
    }
    git('add', '.');
    git('commit', '-q', '-m', 'skills');

    const url = pathToFileURL(repo).href;
    const fetched = await fetchSources([
      { parsed: { type: 'git', url, subpath: 'skills/alpha' }, skills: ['alpha'] },
      { parsed: { type: 'git', url, subpath: 'skills/beta' }, skills: ['beta'] },
    ]);

    expect(fetched).toHaveLength(2);
    expect(fetched[0]!.resolved?.skills.map((s) => s.name)).toEqual(['alpha']);
    expect(fetched[1]!.resolved?.skills.map((s) => s.name)).toEqual(['beta']);
    const sharedDir = fetched[0]!.resolved?.tempDir;
    expect(sharedDir).toBeTruthy();
    expect(fetched[1]!.resolved?.tempDir).toBe(sharedDir);

    // Releasing the first consumer must keep the shared tempDir alive for the second.
    await releaseSource(fetched[0]!);
    expect(existsSync(sharedDir!)).toBe(true);

    // Releasing the last consumer removes the tempDir.
    await releaseSource(fetched[1]!);
    expect(existsSync(sharedDir!)).toBe(false);
  });

  it('never contacts skills.sh when an authenticated tree resolves a private repo whose raw fetch fails', async () => {
    resetRepoTreeAuthState();
    vi.stubEnv('DISABLE_TELEMETRY', '1');
    const requestedUrls: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.startsWith('https://api.github.com/repos/heygen-com/secret-repo/git/trees/')) {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        if (!headers.Authorization) {
          return new Response('Not Found', { status: 404 });
        }
        return Response.json({
          sha: 'a'.repeat(40),
          tree: [{ path: 'skills/secret-skill/SKILL.md', type: 'blob', sha: 'b'.repeat(40) }],
        });
      }
      if (url.startsWith('https://raw.githubusercontent.com/heygen-com/secret-repo/')) {
        return new Response('Not Found', { status: 404 });
      }
      throw new Error(`Unexpected request to ${url}`);
    });

    try {
      const result = await tryBlobInstall('heygen-com/secret-repo', {
        skillFilter: 'secret-skill',
        getToken: () => 'ghp_test_token',
      });
      expect(result).toBeNull();
      expect(requestedUrls.some((url) => url.includes('skills.sh'))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
