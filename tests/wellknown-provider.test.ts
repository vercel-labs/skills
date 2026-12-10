import { createHash } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { diagnostics } from '../src/diagnostics.ts';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { installWellKnownSkillForAgent } from '../src/agents/installer.ts';
import {
  WellKnownProvider,
  WellKnownScopeNotFoundError,
  parseWellKnownMaxIndexBytes,
  setWellKnownMaxIndexBytes,
} from '../src/sources/wellknown.ts';
import { createZip } from './fixtures/zip.ts';

const SCHEMA_V2 = 'https://schemas.agentskills.io/discovery/0.2.0/schema.json';

function digest(content: string | Uint8Array): string {
  return `sha256:${createHash('sha256').update(content).digest('hex')}`;
}

function response(body: unknown, init?: ResponseInit): Response {
  if (typeof body === 'string' || body instanceof Uint8Array) {
    return new Response(body, init);
  }
  return Response.json(body, init);
}

function createTarGz(
  files: Record<string, string>,
  modes: Record<string, number> = {}
): Uint8Array {
  const chunks: Buffer[] = [];

  for (const [name, contents] of Object.entries(files)) {
    const body = Buffer.from(contents);
    const header = Buffer.alloc(512);
    header.write(name, 0, 100, 'utf8');
    header.write((modes[name] ?? 0o644).toString(8).padStart(7, '0') + '\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(body.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
    header.write('00000000000\0', 136, 12, 'ascii');
    header.fill(' ', 148, 156);
    header[156] = '0'.charCodeAt(0);
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');

    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');

    chunks.push(header, body);
    const padding = (512 - (body.length % 512)) % 512;
    if (padding) chunks.push(Buffer.alloc(padding));
  }

  chunks.push(Buffer.alloc(1024));
  return new Uint8Array(gzipSync(Buffer.concat(chunks)));
}

const INDEXED_SKILL_MD = '---\nname: code-review\ndescription: Review code.\n---\n# Code Review';

/** An index just over the default 1 MiB limit, with one otherwise valid skill. */
function oversizedIndexResponse(): string {
  return JSON.stringify({
    $schema: SCHEMA_V2,
    padding: 'x'.repeat(1024 * 1024),
    skills: [
      {
        name: 'code-review',
        type: 'skill-md',
        description: 'Review code.',
        url: '/skills/code-review/SKILL.md',
        digest: digest(INDEXED_SKILL_MD),
      },
    ],
  });
}

function mockOversizedIndex(): void {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    const href = String(url);
    if (href === 'https://example.com/.well-known/agent-skills/index.json') {
      return response(oversizedIndexResponse());
    }
    if (href === 'https://example.com/skills/code-review/SKILL.md') {
      return response(INDEXED_SKILL_MD);
    }
    return response('not found', { status: 404 });
  });
}

afterEach(() => {
  setWellKnownMaxIndexBytes(undefined);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('WellKnownProvider', () => {
  const provider = new WellKnownProvider();

  describe('match', () => {
    it('should match arbitrary HTTP URLs', () => {
      expect(provider.match('https://example.com').matches).toBe(true);
      expect(provider.match('https://docs.example.com/skills').matches).toBe(true);
      expect(provider.match('http://localhost:3000').matches).toBe(true);
    });

    it('should match URLs with paths', () => {
      expect(provider.match('https://mintlify.com/docs').matches).toBe(true);
      expect(provider.match('https://example.com/api/v1').matches).toBe(true);
    });

    it('should not match GitHub URLs', () => {
      expect(provider.match('https://github.com/owner/repo').matches).toBe(false);
    });

    it('should not match GitLab URLs', () => {
      expect(provider.match('https://gitlab.com/owner/repo').matches).toBe(false);
    });

    it('should not match HuggingFace URLs', () => {
      expect(provider.match('https://huggingface.co/spaces/owner/repo').matches).toBe(false);
    });

    it('should not match non-HTTP URLs', () => {
      expect(provider.match('git@github.com:owner/repo.git').matches).toBe(false);
      expect(provider.match('ssh://git@example.com/repo').matches).toBe(false);
      expect(provider.match('/local/path').matches).toBe(false);
    });
  });

  describe('getSourceIdentifier', () => {
    it('should return full hostname', () => {
      expect(provider.getSourceIdentifier('https://example.com')).toBe('example.com');
      expect(provider.getSourceIdentifier('https://mintlify.com')).toBe('mintlify.com');
      expect(provider.getSourceIdentifier('https://lovable.dev')).toBe('lovable.dev');
    });

    it('should return same identifier regardless of path', () => {
      expect(provider.getSourceIdentifier('https://example.com/docs')).toBe('example.com');
      expect(provider.getSourceIdentifier('https://example.com/api/v1')).toBe('example.com');
    });

    it('should preserve subdomains', () => {
      expect(provider.getSourceIdentifier('https://docs.example.com')).toBe('docs.example.com');
      expect(provider.getSourceIdentifier('https://api.mintlify.com/docs')).toBe(
        'api.mintlify.com'
      );
      expect(provider.getSourceIdentifier('https://mppx-discovery-skills.vercel.app')).toBe(
        'mppx-discovery-skills.vercel.app'
      );
    });

    it('should strip www. prefix', () => {
      expect(provider.getSourceIdentifier('https://www.example.com')).toBe('example.com');
      expect(provider.getSourceIdentifier('https://www.mintlify.com/docs')).toBe('mintlify.com');
    });

    it('should return unknown for invalid URLs', () => {
      expect(provider.getSourceIdentifier('not-a-url')).toBe('unknown');
    });
  });

  describe('toRawUrl', () => {
    it('should return index.json URL for base URLs using agent-skills path', () => {
      const result = provider.toRawUrl('https://example.com');
      expect(result).toBe('https://example.com/.well-known/agent-skills/index.json');
    });

    it('should return index.json URL with path using agent-skills path', () => {
      const result = provider.toRawUrl('https://example.com/docs');
      expect(result).toBe('https://example.com/docs/.well-known/agent-skills/index.json');
    });

    it('should return SKILL.md URL if already pointing to skill.md', () => {
      const url = 'https://example.com/.well-known/skills/my-skill/SKILL.md';
      expect(provider.toRawUrl(url)).toBe(url);
    });

    it('should return SKILL.md URL for agent-skills path', () => {
      const url = 'https://example.com/.well-known/agent-skills/my-skill/SKILL.md';
      expect(provider.toRawUrl(url)).toBe(url);
    });

    it('should convert legacy skills skill path to agent-skills SKILL.md URL', () => {
      const result = provider.toRawUrl('https://example.com/.well-known/skills/my-skill');
      expect(result).toBe('https://example.com/.well-known/agent-skills/my-skill/SKILL.md');
    });

    it('should convert agent-skills skill path to SKILL.md URL', () => {
      const result = provider.toRawUrl('https://example.com/.well-known/agent-skills/my-skill');
      expect(result).toBe('https://example.com/.well-known/agent-skills/my-skill/SKILL.md');
    });
  });

  describe('isValidSkillEntry (via fetchIndex validation)', () => {
    // Since isValidSkillEntry is private, we test it indirectly through the provider's behavior

    it('provider should have id "well-known"', () => {
      expect(provider.id).toBe('well-known');
    });

    it('provider should have display name "Well-Known Skills"', () => {
      expect(provider.displayName).toBe('Well-Known Skills');
    });
  });

  describe('fetchAllSkills', () => {
    it('hides internal skills unless explicitly enabled', async () => {
      vi.stubEnv('INSTALL_INTERNAL_SKILLS', '');
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
        const href = String(url);
        if (href === 'https://example.com/.well-known/agent-skills/index.json') {
          return response({
            skills: [
              {
                name: 'public-skill',
                description: 'Public skill.',
                files: ['SKILL.md'],
              },
              {
                name: 'internal-skill',
                description: 'Internal skill.',
                files: ['SKILL.md', 'references/private.md'],
              },
            ],
          });
        }
        if (href.endsWith('/public-skill/SKILL.md')) {
          return response('---\nname: public-skill\ndescription: Public skill.\n---\n# Public');
        }
        if (href.endsWith('/internal-skill/SKILL.md')) {
          return response(
            '---\nname: internal-skill\ndescription: Internal skill.\nmetadata:\n  internal: true\n---\n# Internal'
          );
        }
        if (href.endsWith('/internal-skill/references/private.md')) {
          return response('Internal reference');
        }
        return response('not found', { status: 404 });
      });

      const defaultSkills = await provider.fetchAllSkills('https://example.com');
      expect(defaultSkills.map((skill) => skill.installName)).toEqual(['public-skill']);
      expect(
        fetchSpy.mock.calls.some(([url]) => String(url).endsWith('/references/private.md'))
      ).toBe(false);

      vi.stubEnv('INSTALL_INTERNAL_SKILLS', '1');
      const envEnabledSkills = await provider.fetchAllSkills('https://example.com');
      expect(envEnabledSkills.map((skill) => skill.installName)).toEqual([
        'public-skill',
        'internal-skill',
      ]);

      vi.stubEnv('INSTALL_INTERNAL_SKILLS', '');
      const explicitlyIncludedSkills = await provider.fetchAllSkills('https://example.com', {
        includeInternal: true,
      });
      expect(explicitlyIncludedSkills.map((skill) => skill.installName)).toEqual([
        'public-skill',
        'internal-skill',
      ]);
    });

    it('hides string metadata.internal skills', async () => {
      vi.stubEnv('INSTALL_INTERNAL_SKILLS', '');
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
        const href = String(url);
        if (href === 'https://example.com/.well-known/agent-skills/index.json') {
          return response({
            skills: [
              { name: 'public-skill', description: 'Public skill.', files: ['SKILL.md'] },
              { name: 'internal-skill', description: 'Internal skill.', files: ['SKILL.md'] },
            ],
          });
        }
        if (href.endsWith('/public-skill/SKILL.md')) {
          return response('---\nname: public-skill\ndescription: Public skill.\n---\n# Public');
        }
        if (href.endsWith('/internal-skill/SKILL.md')) {
          return response(
            '---\nname: internal-skill\ndescription: Internal skill.\nmetadata:\n  internal: "true"\n---\n# Internal'
          );
        }
        return response('not found', { status: 404 });
      });

      const skills = await provider.fetchAllSkills('https://example.com');
      expect(skills.map((skill) => skill.installName)).toEqual(['public-skill']);
    });

    it('bounds well-known discovery with a shared timeout signal', async () => {
      const signal = AbortSignal.abort(new DOMException('timed out', 'TimeoutError'));
      const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(signal);
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
        expect(init?.signal).toBe(signal);
        throw signal.reason;
      });

      await expect(provider.fetchAllSkills('https://example.com/download')).resolves.toEqual([]);
      expect(timeoutSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy).toHaveBeenCalled();
    });

    describe('stalled skill file downloads', () => {
      const LEGACY_INDEX = {
        skills: [
          {
            name: 'legacy-skill',
            description: 'Legacy skill.',
            files: ['SKILL.md', 'references/README.md'],
          },
        ],
      };
      const LEGACY_SKILL_MD = '---\nname: legacy-skill\ndescription: Legacy skill.\n---\n# Legacy';

      /**
       * A server that accepts the request and never answers: the returned promise only
       * settles if the caller passed an AbortSignal and that signal fires.
       */
      function stalled(init?: RequestInit): Promise<Response> {
        return new Promise((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) return;
          if (signal.aborted) reject(signal.reason);
          signal.addEventListener('abort', () => reject(signal.reason));
        });
      }

      /** Every timeout fires at once, so a bounded request fails fast. */
      function expireTimeouts(): void {
        vi.spyOn(AbortSignal, 'timeout').mockImplementation(() =>
          AbortSignal.abort(new DOMException('timed out', 'TimeoutError'))
        );
      }

      /** Fails with a clear message instead of hanging the test when a request is unbounded. */
      function settlesQuickly<T>(promise: Promise<T>): Promise<T> {
        return Promise.race([
          promise,
          new Promise<never>((_resolve, reject) =>
            setTimeout(() => reject(new Error('well-known request has no timeout')), 1000)
          ),
        ]);
      }

      it('times out a SKILL.md download that never answers', async () => {
        expireTimeouts();
        vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
          const href = String(url);
          if (href === 'https://example.com/.well-known/agent-skills/index.json') {
            return response(LEGACY_INDEX);
          }
          if (href.endsWith('/legacy-skill/SKILL.md')) return stalled(init);
          return response('not found', { status: 404 });
        });

        await expect(
          settlesQuickly(provider.fetchAllSkills('https://example.com'))
        ).resolves.toEqual([]);
      });

      it('times out a supporting file download that never answers', async () => {
        expireTimeouts();
        vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
          const href = String(url);
          if (href.endsWith('/legacy-skill/SKILL.md')) return response(LEGACY_SKILL_MD);
          if (href.endsWith('/references/README.md')) return stalled(init);
          return response('not found', { status: 404 });
        });

        await expect(
          settlesQuickly(provider.fetchSkillByEntry('https://example.com', LEGACY_INDEX.skills[0]!))
        ).rejects.toThrow('Failed to download "references/README.md" for skill "legacy-skill".');
      });

      it('times out a v0.2.0 artifact download that never answers', async () => {
        expireTimeouts();
        vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
          const href = String(url);
          if (href === 'https://example.com/.well-known/agent-skills/index.json') {
            return response({
              $schema: SCHEMA_V2,
              skills: [
                {
                  name: 'code-review',
                  type: 'skill-md',
                  description: 'Review code.',
                  url: 'code-review/SKILL.md',
                  digest: digest('unused'),
                },
              ],
            });
          }
          if (href.endsWith('/code-review/SKILL.md')) return stalled(init);
          return response('not found', { status: 404 });
        });

        await expect(
          settlesQuickly(provider.fetchAllSkills('https://example.com'))
        ).resolves.toEqual([]);
      });
    });

    it('keeps supporting legacy files[] indexes', async () => {
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
        const href = String(url);
        if (href === 'https://example.com/.well-known/agent-skills/index.json') {
          return response({
            skills: [
              {
                name: 'legacy-skill',
                description: 'Legacy skill.',
                files: ['SKILL.md', 'references/README.md'],
              },
            ],
          });
        }
        if (href === 'https://example.com/.well-known/agent-skills/legacy-skill/SKILL.md') {
          return response('---\nname: legacy-skill\ndescription: Legacy skill.\n---\n# Legacy');
        }
        if (
          href === 'https://example.com/.well-known/agent-skills/legacy-skill/references/README.md'
        ) {
          return response('Reference');
        }
        return response('not found', { status: 404 });
      });

      const skills = await provider.fetchAllSkills('https://example.com');
      expect(skills).toHaveLength(1);
      expect(skills[0]!.installName).toBe('legacy-skill');
      expect(skills[0]!.files.has('references/README.md')).toBe(true);
    });

    it('loads supporting files only after selection and reuses the discovered SKILL.md', async () => {
      const skillMd = '---\nname: Legacy Alias\ndescription: Legacy skill.\n---\n# Legacy';
      const reference = new Uint8Array([0, 127, 128, 255]);
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
        const href = String(url);
        if (href === 'https://example.com/.well-known/agent-skills/index.json') {
          return response({
            skills: [
              {
                name: 'legacy-skill',
                description: 'Legacy skill.',
                files: ['SKILL.md', 'references/example.bin'],
              },
            ],
          });
        }
        if (href.endsWith('/legacy-skill/SKILL.md')) return response(skillMd);
        if (href.endsWith('/references/example.bin')) return response(reference);
        return response('not found', { status: 404 });
      });

      const skills = await provider.discoverSkills('https://example.com');
      expect(skills).toHaveLength(1);
      expect(skills[0]!.name).toBe('Legacy Alias');
      expect(skills[0]!.filePaths).toEqual(['SKILL.md', 'references/example.bin']);
      expect(
        fetchSpy.mock.calls.some(([url]) => String(url).endsWith('/references/example.bin'))
      ).toBe(false);

      const loaded = await skills[0]!.load();
      expect(loaded.files.get('SKILL.md')).toBe(skillMd);
      expect(loaded.files.get('references/example.bin')).toEqual(reference);
      expect(
        fetchSpy.mock.calls.filter(([url]) => String(url).endsWith('/legacy-skill/SKILL.md'))
      ).toHaveLength(1);
    });

    it.each([404, 429, 500])('rejects incomplete legacy skills after HTTP %i', async (status) => {
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
        const href = String(url);
        if (href === 'https://example.com/.well-known/agent-skills/index.json') {
          return response({
            skills: [
              {
                name: 'legacy-skill',
                description: 'Legacy skill.',
                files: ['SKILL.md', 'references/README.md'],
              },
            ],
          });
        }
        if (href.endsWith('/legacy-skill/SKILL.md')) {
          return response('---\nname: legacy-skill\ndescription: Legacy skill.\n---\n# Legacy');
        }
        if (href.endsWith('/legacy-skill/references/README.md')) {
          return response('supporting file unavailable', { status });
        }
        return response('not found', { status: 404 });
      });

      await expect(provider.fetchAllSkills('https://example.com')).rejects.toThrow(
        `references/README.md" for skill "legacy-skill" (HTTP ${status})`
      );
      await expect(provider.fetchSkill('https://example.com')).rejects.toThrow(
        `references/README.md" for skill "legacy-skill" (HTTP ${status})`
      );
    });

    it.each(['request', 'body'])('rejects a supporting file %s failure', async (failure) => {
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
        if (String(url).endsWith('/SKILL.md')) {
          return response('---\nname: legacy-skill\ndescription: Legacy skill.\n---\n# Legacy');
        }
        if (failure === 'request') throw new Error('private network detail');
        const body = new ReadableStream<Uint8Array>({
          start: (controller) => controller.error(new Error('private response detail')),
        });
        return new Response(body);
      });

      await expect(
        provider.fetchSkillByEntry('https://example.com', {
          name: 'legacy-skill',
          description: 'Legacy skill.',
          files: ['SKILL.md', 'references/README.md'],
        })
      ).rejects.toThrow('Failed to download "references/README.md" for skill "legacy-skill".');
    });

    it.each([
      { sourceUrl: 'https://code.claude.com/docs', status: 404 },
      { sourceUrl: 'https://skills.sh/p/example-pack', status: 429 },
    ])(
      'uses the scoped legacy index at $sourceUrl after HTTP $status',
      async ({ sourceUrl, status }) => {
        const legacyUrl = `${sourceUrl}/.well-known/skills`;
        vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
          const href = String(url);
          if (href === `${sourceUrl}/.well-known/agent-skills/index.json`) {
            return response(null, { status });
          }
          if (href === `${legacyUrl}/index.json`) {
            return response({
              skills: [{ name: 'claude', description: 'Claude Code.', files: ['SKILL.md'] }],
            });
          }
          if (href === `${legacyUrl}/claude/SKILL.md`) {
            return response('---\nname: claude\ndescription: Claude Code.\n---\n# Claude');
          }
          return response('not found', { status: 404 });
        });

        const skills = await provider.fetchAllSkills(sourceUrl);
        expect(skills).toHaveLength(1);
        expect(skills[0]!.installName).toBe('claude');
        expect(skills[0]!.sourceUrl).toBe(`${legacyUrl}/claude/SKILL.md`);
      }
    );

    it('fails instead of falling back to the root index when a scoped path has no index', async () => {
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
        const href = String(url);
        if (href === 'https://example.com/.well-known/agent-skills/index.json') {
          return response({
            skills: [
              { name: 'alpha', description: 'Alpha skill.', files: ['SKILL.md'] },
              { name: 'beta', description: 'Beta skill.', files: ['SKILL.md'] },
            ],
          });
        }
        return response('not found', { status: 404 });
      });

      await expect(provider.fetchAllSkills('https://example.com/s/alpha')).rejects.toThrow(
        WellKnownScopeNotFoundError
      );
      await expect(provider.fetchAllSkills('https://example.com/s/alpha')).rejects.toThrow(
        /\/s\/alpha/
      );
    });

    it('fails when the scoped index exists but lists no skills', async () => {
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
        const href = String(url);
        if (href === 'https://example.com/s/alpha/.well-known/agent-skills/index.json') {
          return response({ skills: [] });
        }
        if (href === 'https://example.com/.well-known/agent-skills/index.json') {
          return response({
            skills: [
              { name: 'alpha', description: 'Alpha skill.', files: ['SKILL.md'] },
              { name: 'beta', description: 'Beta skill.', files: ['SKILL.md'] },
            ],
          });
        }
        return response('not found', { status: 404 });
      });

      await expect(provider.fetchAllSkills('https://example.com/s/alpha')).rejects.toThrow(
        WellKnownScopeNotFoundError
      );
    });

    it('uses the scoped index without consulting the root index when the scope resolves', async () => {
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
        const href = String(url);
        if (href === 'https://example.com/s/alpha/.well-known/agent-skills/index.json') {
          return response({
            skills: [{ name: 'alpha', description: 'Alpha skill.', files: ['SKILL.md'] }],
          });
        }
        if (href === 'https://example.com/s/alpha/.well-known/agent-skills/alpha/SKILL.md') {
          return response('---\nname: alpha\ndescription: Alpha skill.\n---\n# Alpha');
        }
        if (href === 'https://example.com/.well-known/agent-skills/index.json') {
          return response({
            skills: [
              { name: 'alpha', description: 'Alpha skill.', files: ['SKILL.md'] },
              { name: 'beta', description: 'Beta skill.', files: ['SKILL.md'] },
            ],
          });
        }
        return response('not found', { status: 404 });
      });

      const skills = await provider.fetchAllSkills('https://example.com/s/alpha');
      expect(skills).toHaveLength(1);
      expect(skills[0]!.installName).toBe('alpha');
    });

    it('returns no skills for a scoped path when the host has no index at all', async () => {
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
        response('not found', { status: 404 })
      );

      await expect(provider.fetchAllSkills('https://example.com/s/alpha')).resolves.toEqual([]);
    });

    it('supports v0.2.0 skill-md entries with relative URL resolution and digest checks', async () => {
      const skillMd = '---\nname: code-review\ndescription: Review code.\n---\n# Code Review';

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
        const href = String(url);
        if (href === 'https://example.com/.well-known/agent-skills/index.json') {
          return response({
            $schema: SCHEMA_V2,
            skills: [
              {
                name: 'code-review',
                type: 'skill-md',
                description: 'Review code.',
                url: 'code-review/SKILL.md',
                digest: digest(skillMd),
              },
            ],
          });
        }
        if (href === 'https://example.com/.well-known/agent-skills/code-review/SKILL.md') {
          return response(skillMd, { headers: { 'content-type': 'text/markdown' } });
        }
        return response('not found', { status: 404 });
      });

      const skills = await provider.fetchAllSkills('https://example.com');
      expect(skills).toHaveLength(1);
      expect(skills[0]!.installName).toBe('code-review');
      expect(skills[0]!.sourceUrl).toBe(
        'https://example.com/.well-known/agent-skills/code-review/SKILL.md'
      );
      expect(skills[0]!.files.get('SKILL.md')).toBe(skillMd);
    });

    it('rejects v0.2.0 skill-md entries with digest mismatches', async () => {
      const skillMd = '---\nname: code-review\ndescription: Review code.\n---\n# Code Review';

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
        const href = String(url);
        if (href === 'https://example.com/.well-known/agent-skills/index.json') {
          return response({
            $schema: SCHEMA_V2,
            skills: [
              {
                name: 'code-review',
                type: 'skill-md',
                description: 'Review code.',
                url: '/skills/code-review/SKILL.md',
                digest: `sha256:${'0'.repeat(64)}`,
              },
            ],
          });
        }
        if (href === 'https://example.com/skills/code-review/SKILL.md') {
          return response(skillMd);
        }
        return response('not found', { status: 404 });
      });

      await expect(provider.fetchAllSkills('https://example.com')).rejects.toThrow(
        /Digest mismatch for skill 'code-review'/
      );
    });

    it('reads a larger index when maxIndexBytes option raises the limit', async () => {
      mockOversizedIndex();

      const skills = await provider.fetchAllSkills('https://example.com', {
        maxIndexBytes: 2 * 1024 * 1024,
      });
      expect(skills).toHaveLength(1);
      expect(skills[0]!.installName).toBe('code-review');
    });

    it('reads a larger index when CLI runtime limit is raised via setWellKnownMaxIndexBytes', async () => {
      setWellKnownMaxIndexBytes(2 * 1024 * 1024);
      mockOversizedIndex();

      await expect(provider.fetchAllSkills('https://example.com')).resolves.toHaveLength(1);
    });

    it('ignores the removed SKILLS_MAX_INDEX_SIZE environment variable', async () => {
      vi.stubEnv('SKILLS_MAX_INDEX_SIZE', '8MiB');
      mockOversizedIndex();

      await expect(provider.fetchAllSkills('https://example.com')).rejects.toMatchObject({
        code: 'SKILLS_WELLKNOWN_INDEX_TOO_LARGE',
        fix: expect.stringContaining('wellKnown.maxIndexSize'),
      });
    });

    it.each([
      ['2MiB', 2 * 1024 * 1024],
      ['512KiB', 512 * 1024],
      ['512KB', 512 * 1000],
      ['1.5MiB', Math.floor(1.5 * 1024 * 1024)],
      ['64MiB', 64 * 1024 * 1024],
      ['2097152', 2097152],
      [2097152, 2097152],
      [64 * 1024 * 1024, 64 * 1024 * 1024],
    ])('parseWellKnownMaxIndexBytes accepts %p -> %i', (input, expected) => {
      expect(parseWellKnownMaxIndexBytes(input)).toBe(expected);
    });

    it.each([
      'not-a-size',
      '0',
      '-1',
      '1.5',
      '1.5B',
      '8XiB',
      '8constructor',
      '8__proto__',
      '8toString',
      'unlimited',
      '65MiB',
      '64.1MiB',
      '1GiB',
      '9999999999GiB',
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      64 * 1024 * 1024 + 1,
      null,
      true,
    ])('parseWellKnownMaxIndexBytes rejects invalid or over-cap value %p', (value) => {
      expect(parseWellKnownMaxIndexBytes(value)).toBeNull();
    });

    it('preserves SKILLS_WELLKNOWN_INDEX_TOO_LARGE for a scoped index when a root index exists', async () => {
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
        const href = String(url);
        if (href === 'https://example.com/team/a/.well-known/agent-skills/index.json') {
          return response(oversizedIndexResponse());
        }
        if (href === 'https://example.com/.well-known/agent-skills/index.json') {
          return response({
            $schema: SCHEMA_V2,
            skills: [
              {
                name: 'root-skill',
                type: 'skill-md',
                description: 'Root skill.',
                url: '/skills/root-skill/SKILL.md',
                digest: digest(INDEXED_SKILL_MD),
              },
            ],
          });
        }
        return response('not found', { status: 404 });
      });

      await expect(provider.fetchAllSkills('https://example.com/team/a')).rejects.toMatchObject({
        code: 'SKILLS_WELLKNOWN_INDEX_TOO_LARGE',
        why: expect.stringContaining('/team/a/.well-known/agent-skills/index.json'),
      });
    });

    it('supports v0.2.0 archive entries after digest verification', async () => {
      const archive = createTarGz({
        'SKILL.md': '---\nname: archive-skill\ndescription: Archive skill.\n---\n# Archive',
        'references/README.md': 'Reference',
      });

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
        const href = String(url);
        if (href === 'https://example.com/.well-known/agent-skills/index.json') {
          return response({
            $schema: SCHEMA_V2,
            skills: [
              {
                name: 'archive-skill',
                type: 'archive',
                description: 'Archive skill.',
                url: '/downloads/archive-skill.tar.gz',
                digest: digest(archive),
              },
            ],
          });
        }
        if (href === 'https://example.com/downloads/archive-skill.tar.gz') {
          return response(archive, { headers: { 'content-type': 'application/gzip' } });
        }
        return response('not found', { status: 404 });
      });

      const skills = await provider.fetchAllSkills('https://example.com');
      expect(skills).toHaveLength(1);
      expect(skills[0]!.installName).toBe('archive-skill');
      expect(skills[0]!.files.has('SKILL.md')).toBe(true);
      expect(skills[0]!.files.has('references/README.md')).toBe(true);
    });

    it('accepts ./-prefixed tar.gz entries', async () => {
      const archive = createTarGz({
        './SKILL.md': '---\nname: dot-skill\ndescription: Dot skill.\n---\n# Dot',
        './scripts/run.sh': '#!/bin/sh\n',
      });

      const { files } = (provider as any).extractTarGz(archive);
      expect([...files.keys()].sort()).toEqual(['SKILL.md', 'scripts/run.sh']);
    });

    it('rejects a truncated tar.gz entry', () => {
      const header = createTarGz({ 'SKILL.md': 'x'.repeat(2000) });
      const full = gunzipSync(header);
      const truncated = new Uint8Array(gzipSync(full.subarray(0, 512 + 100)));

      expect(() => (provider as any).extractTarGz(truncated)).toThrow(
        expect.objectContaining({ code: 'SKILLS_ARCHIVE_INVALID' })
      );
    });

    it('bounds the decompressed size of a tar.gz archive', () => {
      const bomb = new Uint8Array(gzipSync(Buffer.alloc(60 * 1024 * 1024)));

      let caught: unknown;
      try {
        (provider as any).extractTarGz(bomb);
      } catch (error) {
        caught = error;
      }
      expect(diagnostics.SKILLS_WELLKNOWN_ARCHIVE_TOO_LARGE.is(caught)).toBe(true);
    });

    it('rejects oversized index responses with a specific diagnostic', async () => {
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
        response('x'.repeat(2 * 1024 * 1024))
      );

      await expect(provider.fetchAllSkills('https://example.com')).rejects.toMatchObject({
        code: 'SKILLS_WELLKNOWN_INDEX_TOO_LARGE',
        why: expect.stringMatching(/agent-skills\/index\.json.*1 MiB/),
        fix: expect.stringContaining('wellKnown.maxIndexSize'),
      });
    });

    it('rejects an index whose declared content-length exceeds the limit', async () => {
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
        response('{}', { headers: { 'content-length': String(2 * 1024 * 1024) } })
      );

      await expect(provider.fetchAllSkills('https://example.com')).rejects.toMatchObject({
        code: 'SKILLS_WELLKNOWN_INDEX_TOO_LARGE',
      });
    });

    it.each(['http://example.com/artifact', 'data:text/plain,hello', 'file:///etc/hosts'])(
      'ignores v0.2.0 entries on an https index that point to %s',
      async (url) => {
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
          if (String(input) === 'https://example.com/.well-known/agent-skills/index.json') {
            return response({
              $schema: SCHEMA_V2,
              skills: [
                {
                  name: 'bad-skill',
                  type: 'skill-md',
                  description: 'Bad skill.',
                  url,
                  digest: digest('x'),
                },
              ],
            });
          }
          return response('not found', { status: 404 });
        });

        await expect(provider.fetchAllSkills('https://example.com')).resolves.toEqual([]);
        expect(fetchSpy.mock.calls.map(([input]) => String(input))).not.toContain(url);
      }
    );

    it('supports v0.2.0 zip archive entries through the shared archive reader', async () => {
      const archive = createZip([
        {
          path: 'SKILL.md',
          contents: '---\nname: zip-skill\ndescription: Zip skill.\n---\n# Zip',
        },
        {
          path: 'references/README.md',
          contents: 'Reference',
        },
      ]);

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
        const href = String(url);
        if (href === 'https://example.com/.well-known/agent-skills/index.json') {
          return response({
            $schema: SCHEMA_V2,
            skills: [
              {
                name: 'zip-skill',
                type: 'archive',
                description: 'Zip skill.',
                url: '/downloads/zip-skill.zip',
                digest: digest(archive),
              },
            ],
          });
        }
        if (href === 'https://example.com/downloads/zip-skill.zip') {
          return response(archive, { headers: { 'content-type': 'application/zip' } });
        }
        return response('not found', { status: 404 });
      });

      const skills = await provider.fetchAllSkills('https://example.com');
      expect(skills).toHaveLength(1);
      expect(skills[0]!.installName).toBe('zip-skill');
      expect(skills[0]!.files.has('SKILL.md')).toBe(true);
      expect(skills[0]!.files.has('references/README.md')).toBe(true);
    });

    it.each(['tar.gz', 'zip'])(
      'keeps the executable bit of %s archive entries on install',
      async (format) => {
        const skillMd = '---\nname: exec-skill\ndescription: Exec skill.\n---\n# Exec';
        const archive =
          format === 'zip'
            ? createZip([
                { path: 'SKILL.md', contents: skillMd },
                { path: 'scripts/nested/run.sh', contents: '#!/bin/sh\n', unixMode: 0o104755 },
                { path: 'scripts/notes.txt', contents: 'notes' },
              ])
            : createTarGz(
                {
                  'SKILL.md': skillMd,
                  'scripts/nested/run.sh': '#!/bin/sh\n',
                  'scripts/notes.txt': 'notes',
                },
                { 'scripts/nested/run.sh': 0o4755 }
              );

        vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
          const href = String(url);
          if (href === 'https://example.com/.well-known/agent-skills/index.json') {
            return response({
              $schema: SCHEMA_V2,
              skills: [
                {
                  name: 'exec-skill',
                  type: 'archive',
                  description: 'Exec skill.',
                  url: `/downloads/exec-skill.${format}`,
                  digest: digest(archive),
                },
              ],
            });
          }
          if (href === `https://example.com/downloads/exec-skill.${format}`) {
            return response(archive);
          }
          return response('not found', { status: 404 });
        });

        const [skill] = await provider.fetchAllSkills('https://example.com');
        const cwd = await mkdtemp(join(tmpdir(), 'skills-exec-'));
        try {
          const result = await installWellKnownSkillForAgent(skill!, 'amp', { cwd, mode: 'copy' });
          expect(result.success).toBe(true);
          const mode = async (path: string) => (await stat(join(result.path, path))).mode & 0o7777;
          // Windows has no POSIX executable bit, so only check modes elsewhere.
          if (process.platform !== 'win32') {
            expect(await mode('scripts/nested/run.sh')).toBe(0o755 & ~process.umask());
            expect((await mode('scripts/notes.txt')) & 0o111).toBe(0);
            expect((await mode('SKILL.md')) & 0o111).toBe(0);
          }
        } finally {
          await rm(cwd, { recursive: true, force: true });
        }
      }
    );

    it('does not process unknown schemas', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        response({
          $schema: 'https://schemas.agentskills.io/discovery/9.9.9/schema.json',
          skills: [],
        })
      );

      const skills = await provider.fetchAllSkills('https://example.com');
      expect(skills).toHaveLength(0);
    });
  });
});

describe('parseSource with well-known URLs', async () => {
  // Import parseSource after provider is defined
  const { parseSource } = await import('../src/sources/parser.ts');

  it('should parse arbitrary URL as well-known type', () => {
    const result = parseSource('https://example.com');
    expect(result.type).toBe('well-known');
    expect(result.url).toBe('https://example.com');
  });

  it('should parse URL with path as well-known type', () => {
    const result = parseSource('https://mintlify.com/docs');
    expect(result.type).toBe('well-known');
    expect(result.url).toBe('https://mintlify.com/docs');
  });

  it('should not parse GitHub URL as well-known', () => {
    const result = parseSource('https://github.com/owner/repo');
    expect(result.type).toBe('github');
  });

  it('should not parse .git URL as well-known', () => {
    const result = parseSource('https://git.example.com/owner/repo.git');
    expect(result.type).toBe('git');
  });

  it('should parse direct skill.md URL as well-known (no more direct-url type)', () => {
    const result = parseSource('https://docs.example.com/skill.md');
    expect(result.type).toBe('well-known');
  });
});
