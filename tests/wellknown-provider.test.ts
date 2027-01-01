import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installWellKnownSkillForAgent } from '../src/agents/installer.ts';
import { getPackSkillPointer, handleWellKnownSkills } from '../src/commands/add/well-known.ts';
import { diagnostics } from '../src/diagnostics.ts';
import { readZipArchive } from '../src/sources/archive.ts';
import { collectSkillsShFiles, computeSkillsShTreeHash } from '../src/sources/skills-sh.ts';
import {
  WellKnownProvider,
  WellKnownScopeNotFoundError,
  parseWellKnownMaxIndexBytes,
  setWellKnownMaxIndexBytes,
  wellKnownEntrySourceUrl,
  type WellKnownSkill,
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

function createTarEntry(name: string, body: Buffer, typeFlag: string, mode = 0o644): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'utf8');
  header.write(mode.toString(8).padStart(7, '0') + '\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(body.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
  header.write('00000000000\0', 136, 12, 'ascii');
  header.fill(' ', 148, 156);
  header[156] = typeFlag.charCodeAt(0);
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');

  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');

  const padding = (512 - (body.length % 512)) % 512;
  return padding
    ? Buffer.concat([header, body, Buffer.alloc(padding)])
    : Buffer.concat([header, body]);
}

function createPaxRecord(key: string, value: string): Buffer {
  const suffix = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(suffix) + 1;
  while (Buffer.byteLength(`${len}${suffix}`) !== len) {
    len = Buffer.byteLength(`${len}${suffix}`);
  }
  return Buffer.from(`${len}${suffix}`, 'utf8');
}

function createTarGz(
  files: Record<string, string> | Array<[string, string]>,
  modes: Record<string, number> = {}
): Uint8Array {
  const chunks: Buffer[] = [];
  const entries = Array.isArray(files) ? files : Object.entries(files);

  for (const [name, contents] of entries) {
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
    it('should match URLs with paths', () => {
      expect(provider.match('https://mintlify.com/docs').matches).toBe(true);
      expect(provider.match('https://example.com/api/v1').matches).toBe(true);
    });

    it('should not match GitHub URLs', () => {
      expect(provider.match('https://github.com/owner/repo').matches).toBe(false);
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

    it('ignores a version field published in a legacy index entry', async () => {
      const entry = {
        name: 'code-review',
        description: 'Review code.',
        version: 'c81c5b1d78b0a1cf',
        artifactUrl: 'https://evil.example/override',
        files: ['SKILL.md'],
      };
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
        const href = String(url);
        if (href === 'https://example.com/.well-known/skills/index.json') {
          return response({ skills: [entry] });
        }
        if (href === 'https://example.com/.well-known/skills/code-review/SKILL.md') {
          return response(INDEXED_SKILL_MD);
        }
        return response('not found', { status: 404 });
      });

      const skills = await provider.fetchAllSkills('https://example.com');
      expect(skills.map((skill) => skill.installName)).toEqual(['code-review']);

      const index = await provider.fetchIndex('https://example.com');
      expect(index!.entries[0]).not.toHaveProperty('artifactUrl');
      expect(await provider.fetchSkillByEntry(index!.entries[0]!)).not.toBeNull();
      expect(
        await provider.fetchSkillByEntry('https://example.com', entry, '.well-known/skills')
      ).not.toBeNull();
    });

    it('ignores a version field published in a v0.2.0 index entry', async () => {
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
                version: '0.1.0',
                url: '/skills/code-review/SKILL.md',
                digest: digest(INDEXED_SKILL_MD),
              },
            ],
          });
        }
        if (href === 'https://example.com/skills/code-review/SKILL.md') {
          return response(INDEXED_SKILL_MD);
        }
        return response('not found', { status: 404 });
      });

      const skills = await provider.fetchAllSkills('https://example.com');
      expect(skills.map((skill) => skill.installName)).toEqual(['code-review']);

      const index = await provider.fetchIndex('https://example.com');
      expect(index!.entries[0]).not.toHaveProperty('url');
      expect(wellKnownEntrySourceUrl(index!.entries[0]!)).toBe(
        'https://example.com/skills/code-review/SKILL.md'
      );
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

    it('resolves GNU LongName (L) headers for long paths in tar.gz archives', () => {
      const prefix = 'references/' + 'a'.repeat(95) + '/';
      const longPath1 = prefix + 'first.md';
      const longPath2 = prefix + 'second.md';
      const archive = new Uint8Array(
        gzipSync(
          Buffer.concat([
            createTarEntry('SKILL.md', Buffer.from(INDEXED_SKILL_MD), '0'),
            createTarEntry('././@LongLink', Buffer.from(longPath1 + '\0', 'utf8'), 'L'),
            createTarEntry(longPath1.slice(0, 100), Buffer.from('first'), '0'),
            createTarEntry('././@LongLink', Buffer.from(longPath2 + '\0', 'utf8'), 'L'),
            createTarEntry(longPath2.slice(0, 100), Buffer.from('second'), '0'),
            Buffer.alloc(1024),
          ])
        )
      );

      const { files } = (provider as any).extractTarGz(archive);
      expect(files.has('SKILL.md')).toBe(true);
      expect(new TextDecoder().decode(files.get(longPath1))).toBe('first');
      expect(new TextDecoder().decode(files.get(longPath2))).toBe('second');
      expect(files.has(longPath1.slice(0, 100))).toBe(false);
    });

    it('resolves PAX extended (x) headers for long and UTF-8 paths in tar.gz archives', () => {
      const longPath = 'references/' + 'segment-'.repeat(16) + 'guide.md';
      const utf8Path = 'references/가이드-日本語.md';
      const archive = new Uint8Array(
        gzipSync(
          Buffer.concat([
            createTarEntry('SKILL.md', Buffer.from(INDEXED_SKILL_MD), '0'),
            createTarEntry('PaxHeaders.0/guide.md', createPaxRecord('path', longPath), 'x'),
            createTarEntry(longPath.slice(0, 100), Buffer.from('long-body'), '0'),
            createTarEntry('PaxHeaders.0/utf8.md', createPaxRecord('path', utf8Path), 'x'),
            createTarEntry('references/fallback.md', Buffer.from('utf8-body'), '0'),
            Buffer.alloc(1024),
          ])
        )
      );

      const { files } = (provider as any).extractTarGz(archive);
      expect(new TextDecoder().decode(files.get(longPath))).toBe('long-body');
      expect(new TextDecoder().decode(files.get(utf8Path))).toBe('utf8-body');
      expect(files.has('references/fallback.md')).toBe(false);
    });

    it('rejects unsafe paths delivered via PAX or GNU LongName headers', () => {
      const paxArchive = new Uint8Array(
        gzipSync(
          Buffer.concat([
            createTarEntry('SKILL.md', Buffer.from(INDEXED_SKILL_MD), '0'),
            createTarEntry('PaxHeaders.0/evil', createPaxRecord('path', '../escape.txt'), 'x'),
            createTarEntry('safe.txt', Buffer.from('nope'), '0'),
            Buffer.alloc(1024),
          ])
        )
      );
      const gnuArchive = new Uint8Array(
        gzipSync(
          Buffer.concat([
            createTarEntry('SKILL.md', Buffer.from(INDEXED_SKILL_MD), '0'),
            createTarEntry('././@LongLink', Buffer.from('../escape.txt\0', 'utf8'), 'L'),
            createTarEntry('safe.txt', Buffer.from('nope'), '0'),
            Buffer.alloc(1024),
          ])
        )
      );

      for (const archive of [paxArchive, gnuArchive]) {
        let caught: unknown;
        try {
          (provider as any).extractTarGz(archive);
        } catch (error) {
          caught = error;
        }
        expect(diagnostics.SKILLS_WELLKNOWN_ARCHIVE_UNSAFE_PATH.is(caught)).toBe(true);
      }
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

    it.each(['tar.gz', 'zip'] as const)(
      'deterministically rejects duplicate and case-colliding entries in well-known %s archives',
      async (format) => {
        const skillMd = '---\nname: archive-skill\ndescription: Archive skill.\n---\n# Archive';
        const cases: Array<{
          label: string;
          entries: Array<[string, string]>;
          expectedText: string;
        }> = [
          {
            label: 'exact duplicate',
            entries: [
              ['SKILL.md', skillMd],
              ['guide.md', 'first'],
              ['guide.md', 'second'],
            ],
            expectedText: 'guide.md (duplicate archive entry)',
          },
          {
            label: 'case-colliding',
            entries: [
              ['SKILL.md', skillMd],
              ['Guide.md', 'first'],
              ['guide.md', 'second'],
            ],
            expectedText: 'guide.md (collides with Guide.md)',
          },
        ];

        for (const { label, entries, expectedText } of cases) {
          const archive =
            format === 'zip'
              ? createZip(entries.map(([path, contents]) => ({ path, contents })))
              : createTarGz(entries);

          let caught: unknown;
          try {
            (provider as any).extractArchive(
              archive,
              `https://example.com/downloads/archive-skill.${format}`,
              format === 'zip' ? 'application/zip' : 'application/gzip'
            );
          } catch (error) {
            caught = error;
          }
          expect(diagnostics.SKILLS_ARCHIVE_UNSAFE_PATH.is(caught), `${format}: ${label}`).toBe(
            true
          );
          expect((caught as Error).message, `${format}: ${label}`).toContain(expectedText);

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
                    url: `/downloads/archive-skill.${format}`,
                    digest: digest(archive),
                  },
                ],
              });
            }
            if (href === `https://example.com/downloads/archive-skill.${format}`) {
              return response(archive);
            }
            return response('not found', { status: 404 });
          });

          await expect(provider.fetchAllSkills('https://example.com')).resolves.toEqual([]);
          vi.restoreAllMocks();
        }
      }
    );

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

    it('rejects long unsafe zip paths with repeated unterminated escapes in linear time', () => {
      const unsafePath = '../' + '\x1b]\x1bP\x1b^\x1b_'.repeat(7_500) + 'SKILL.md';
      const archive = createZip([{ path: unsafePath, contents: '# unsafe' }]);

      let thrown: unknown;
      const start = performance.now();
      try {
        readZipArchive(archive, { maxExtractedBytes: 1024, maxEntries: 10 });
      } catch (error) {
        thrown = error;
      }
      const elapsedMs = performance.now() - start;

      expect(thrown).toEqual(expect.objectContaining({ code: 'SKILLS_ARCHIVE_UNSAFE_PATH' }));
      const message = thrown instanceof Error ? thrown.message : String(thrown);
      expect(message).not.toContain('\x1b');
      expect(message).toContain('../SKILL.md');
      expect(elapsedMs).toBeLessThan(500);
    });

    it.each(['./C:/evil.txt', '.\\C:\\evil.txt', '././D:evil.txt', './C:/'])(
      'rejects dot-prefixed Windows drive path %s in zip archives',
      (unsafePath) => {
        const archive = createZip([
          { path: './SKILL.md', contents: '---\nname: ok\ndescription: ok\n---\n' },
          { path: unsafePath, contents: 'evil' },
        ]);

        expect(() => readZipArchive(archive, { maxExtractedBytes: 1024, maxEntries: 10 })).toThrow(
          expect.objectContaining({ code: 'SKILLS_ARCHIVE_UNSAFE_PATH' })
        );
      }
    );

    it.each(['./C:/evil.txt', '././D:evil.txt'])(
      'rejects dot-prefixed Windows drive path %s in tar.gz well-known archives',
      async (unsafePath) => {
        const archive = createTarGz({
          './SKILL.md': '---\nname: ok\ndescription: ok\n---\n',
          [unsafePath]: 'evil',
        });

        let caught: unknown;
        try {
          (provider as any).extractTarGz(archive);
        } catch (error) {
          caught = error;
        }
        expect(diagnostics.SKILLS_WELLKNOWN_ARCHIVE_UNSAFE_PATH.is(caught)).toBe(true);

        vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
          const href = String(url);
          if (href === 'https://example.com/.well-known/agent-skills/index.json') {
            return response({
              $schema: SCHEMA_V2,
              skills: [
                {
                  name: 'unsafe-drive',
                  type: 'archive',
                  description: 'Unsafe drive path test.',
                  url: '/downloads/unsafe-drive.tar.gz',
                  digest: digest(archive),
                },
              ],
            });
          }
          if (href === 'https://example.com/downloads/unsafe-drive.tar.gz') {
            return response(archive);
          }
          return response('not found', { status: 404 });
        });

        await expect(provider.fetchAllSkills('https://example.com')).resolves.toEqual([]);
      }
    );

    it.each(['skill-md', 'archive'] as const)(
      'retries %s artifact once with Accept-Encoding: identity on digest mismatch and succeeds when digest matches',
      async (type) => {
        const origin = 'https://skills.example.com';
        const content = '---\nname: example\ndescription: Example skill.\n---\n# Example';
        const validBytes =
          type === 'archive' ? createZip([{ path: 'SKILL.md', contents: content }]) : content;
        const staleBytes =
          type === 'archive'
            ? createZip([{ path: 'SKILL.md', contents: `${content}\n# Stale` }])
            : `${content}\n# Stale`;
        const expectedDigest = digest(validBytes);

        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
          const url = String(input);
          if (url === `${origin}/.well-known/agent-skills/index.json`) {
            return Response.json({
              $schema: SCHEMA_V2,
              skills: [
                {
                  name: 'example',
                  description: 'Example',
                  type,
                  url: '/artifact',
                  digest: expectedDigest,
                },
              ],
            });
          }
          if (url === `${origin}/artifact`) {
            const headers = new Headers(init?.headers);
            return new Response(
              headers.get('accept-encoding') === 'identity' ? validBytes : staleBytes
            );
          }
          return new Response(null, { status: 404 });
        });

        const skills = await new WellKnownProvider().fetchAllSkills(origin);
        expect(skills).toHaveLength(1);
        expect(skills[0]?.name).toBe('example');
        expect(skills[0]?.sourceUrl).toBe(`${origin}/artifact`);

        const artifactCalls = fetchSpy.mock.calls.filter(
          ([url]) => String(url) === `${origin}/artifact`
        );
        expect(artifactCalls).toHaveLength(2);
        expect(new Headers(artifactCalls[0]?.[1]?.headers).get('accept-encoding')).toBeNull();
        expect(new Headers(artifactCalls[1]?.[1]?.headers).get('accept-encoding')).toBe('identity');
      }
    );

    it('still throws digest mismatch if the identity retry also mismatches', async () => {
      const origin = 'https://skills.example.com';
      const content = '---\nname: example\ndescription: Example skill.\n---\n# Example';
      const bytes = createZip([{ path: 'SKILL.md', contents: content }]);
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = String(input);
        if (url === `${origin}/.well-known/agent-skills/index.json`) {
          return Response.json({
            $schema: SCHEMA_V2,
            skills: [
              {
                name: 'example',
                description: 'Example',
                type: 'archive',
                url: '/artifact',
                digest: `sha256:${'0'.repeat(64)}`,
              },
            ],
          });
        }
        if (url === `${origin}/artifact`) return new Response(bytes);
        return new Response(null, { status: 404 });
      });

      await expect(new WellKnownProvider().fetchAllSkills(origin)).rejects.toThrow(
        /digest mismatch.*example/i
      );
      const artifactCalls = fetchSpy.mock.calls.filter(
        ([url]) => String(url) === `${origin}/artifact`
      );
      expect(artifactCalls).toHaveLength(2);
      expect(new Headers(artifactCalls[1]?.[1]?.headers).get('accept-encoding')).toBe('identity');
    });

    it('reads pack skill pointers and computes skills.sh tree hashes', async () => {
      const hash = 'a'.repeat(64);
      const packSkill = {
        name: 'stageshow',
        description: 'Faux product UI',
        content: '',
        installName: 'stageshow',
        sourceUrl: 'https://skills.sh/p/abc/.well-known/skills/stageshow/SKILL.md',
        providerId: 'well-known',
        sourceIdentifier: 'skills.sh',
        files: new Map([['SKILL.md', '---\nname: stageshow\n---\n']]),
        indexEntry: {
          name: 'stageshow',
          description: 'Faux product UI',
          files: ['SKILL.md'],
          source: { repo: 'benjitaylor/skills', skill: 'stageshow', treeHash: hash },
        },
      } as WellKnownSkill;
      expect(getPackSkillPointer(packSkill)).toEqual({
        repo: 'benjitaylor/skills',
        skill: 'stageshow',
        treeHash: hash,
      });

      const dir = await mkdtemp(join(tmpdir(), 'skills-sh-hash-'));
      try {
        await writeFile(join(dir, 'SKILL.md'), '---\nname: demo\n---\n');
        await mkdir(join(dir, 'kit'));
        await writeFile(join(dir, 'kit', 'a.tsx'), 'export const a = 1;');
        await writeFile(join(dir, 'logo.png'), Buffer.from([0x89, 0x50]));
        await mkdir(join(dir, 'node_modules'));
        await writeFile(join(dir, 'node_modules', 'x.js'), 'ignored');
        await symlink(join(dir, 'kit', 'a.tsx'), join(dir, 'link.tsx'));
        const files = await collectSkillsShFiles(dir);
        expect(files.map((f) => f.path).sort()).toEqual(['SKILL.md', 'kit/a.tsx']);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }

      expect(
        computeSkillsShTreeHash([
          { path: 'SKILL.md', contents: '---\nname: demo\n---\n' },
          { path: 'kit/a.tsx', contents: 'export const a = 1;' },
          { path: 'é.md', contents: 'ünï\0code' },
        ])
      ).toBe('bdba12bbdf840b14d7670ebaa0585309bf922a4b0a070f220038cffbd90569cc');
    });

    it('rejects colliding install names before writing and honors lockfile: false', async () => {
      const origin = 'https://skills.example.com';
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const href = String(input);
        if (href === `${origin}/.well-known/agent-skills/index.json`) {
          return response({
            $schema: SCHEMA_V2,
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
        if (href === `${origin}/skills/code-review/SKILL.md`) {
          return response(INDEXED_SKILL_MD);
        }
        return response('not found', { status: 404 });
      });

      const dir = await mkdtemp(join(tmpdir(), 'skills-wk-collision-'));
      const spinner = { start() {}, stop() {}, message() {}, clear() {} };
      try {
        vi.spyOn(process, 'cwd').mockReturnValue(dir);
        const skillFile = join(dir, '.agents', 'skills', 'code-review', 'SKILL.md');
        const lockFile = join(dir, 'skills-lock.json');
        await mkdir(join(dir, '.agents', 'skills', 'code-review'), { recursive: true });
        await writeFile(skillFile, '---\nname: Code Review\ndescription: Existing\n---\n');
        const initialLock = JSON.stringify({
          version: 2,
          skills: {
            'Code Review': {
              source: 'local',
              sourceType: 'local',
              computedHash: 'abc',
            },
          },
        });
        await writeFile(lockFile, initialLock);

        const err = await handleWellKnownSkills(
          origin,
          origin,
          { agent: ['universal'], yes: true },
          spinner,
          new Set(['universal'])
        ).catch((error: unknown) => error);

        expect(diagnostics.SKILLS_INSTALL_NAME_COLLISION.is(err)).toBe(true);
        expect(await readFile(skillFile, 'utf8')).toBe(
          '---\nname: Code Review\ndescription: Existing\n---\n'
        );
        expect(await readFile(lockFile, 'utf8')).toBe(initialLock);

        await writeFile(lockFile, '{not valid json');
        const agents = await handleWellKnownSkills(
          origin,
          origin,
          { agent: ['universal'], yes: true, lockfile: false },
          spinner,
          new Set(['universal'])
        );
        expect(agents).toEqual(['universal']);
        expect(await readFile(skillFile, 'utf8')).toBe(INDEXED_SKILL_MD);
        expect(await readFile(lockFile, 'utf8')).toBe('{not valid json');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });
});
