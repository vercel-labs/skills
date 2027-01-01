import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as tar from 'tar';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { diagnostics } from '../src/diagnostics.ts';
import { discoverSkills } from '../src/skills/discovery.ts';
import { readZipArchive } from '../src/sources/archive.ts';
import { downloadSource, type DownloadSourceOptions } from '../src/sources/download.ts';
import { createZip } from './fixtures/zip.ts';

function createTar(entries: Array<{ path: string; contents: string }>): Buffer {
  const chunks: Buffer[] = [];
  for (const { path, contents } of entries) {
    const body = Buffer.from(contents);
    const header = Buffer.alloc(512);
    header.write(path, 0, 100, 'utf8');
    header.write('0000644\0', 100, 8, 'ascii');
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
  return Buffer.concat(chunks);
}

function mockFetchFile(filePath: string): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      const bytes = readFileSync(filePath);
      return new Response(bytes, {
        status: 200,
        headers: { 'content-length': String(bytes.length) },
      });
    })
  );
}

describe('downloadSource', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(tmpdir(), `skills-download-source-test-${Date.now()}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('accepts a direct SKILL.md download', async () => {
    const skillFile = join(testDir, 'download');
    writeFileSync(
      skillFile,
      `---
name: direct-url-skill
description: A skill served as a bare markdown download
---

# Direct URL Skill
`
    );
    mockFetchFile(skillFile);

    const downloaded = await downloadSource('https://internal.example.com/download');
    const skills = await discoverSkills(downloaded.rootDir);

    expect(downloaded.kind).toBe('skill-md');
    expect(skills).toHaveLength(1);
    expect(skills[0]!.name).toBe('direct-url-skill');

    rmSync(downloaded.tempDir, { recursive: true, force: true });
  });

  it.each([
    ['tar', false],
    ['tgz', true],
  ])('accepts a %s archive download without relying on the URL extension', async (_label, gzip) => {
    const archiveRoot = join(testDir, 'archive-root');
    const skillDir = join(archiveRoot, 'repo-main', 'skills', 'archive-url-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      `---
name: archive-url-skill
description: A skill served from an archive
---

# Archive URL Skill
`
    );

    const archivePath = join(testDir, `payload.${gzip ? 'tgz' : 'tar'}`);
    await tar.c({ cwd: archiveRoot, gzip, file: archivePath }, ['repo-main']);
    mockFetchFile(archivePath);

    const downloaded = await downloadSource('https://internal.example.com/download');
    const skills = await discoverSkills(downloaded.rootDir);

    expect(downloaded.kind).toBe('archive');
    expect(skills).toHaveLength(1);
    expect(skills[0]!.name).toBe('archive-url-skill');

    rmSync(downloaded.tempDir, { recursive: true, force: true });
  });

  it('accepts an explicit provider download size limit without changing the default', async () => {
    const archiveRoot = join(testDir, 'large-archive-root');
    const skillDir = join(archiveRoot, 'repo-main', 'skills', 'large-url-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: large-url-skill\ndescription: A skill in a large provider bundle\n---\n'
    );

    const archivePath = join(testDir, 'large-payload.tgz');
    await tar.c({ cwd: archiveRoot, gzip: true, file: archivePath }, ['repo-main']);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        const bytes = readFileSync(archivePath);
        return new Response(bytes, {
          status: 200,
          headers: { 'content-length': String(11 * 1024 * 1024) },
        });
      })
    );

    const downloaded = await downloadSource('https://internal.example.com/download', {
      downloadMaxBytes: 12 * 1024 * 1024,
    });
    const skills = await discoverSkills(downloaded.rootDir);

    expect(skills.map((skill) => skill.name)).toEqual(['large-url-skill']);
    rmSync(downloaded.tempDir, { recursive: true, force: true });
  });

  it('accepts a zip archive download without relying on the URL extension', async () => {
    const zipPath = join(testDir, 'payload.zip');
    writeFileSync(
      zipPath,
      createZip([
        {
          path: 'repo-main/skills/zip-url-skill/SKILL.md',
          contents: `---
name: zip-url-skill
description: A skill served from a zip archive
---

# Zip URL Skill
`,
        },
      ])
    );
    mockFetchFile(zipPath);

    const downloaded = await downloadSource('https://internal.example.com/download');
    const skills = await discoverSkills(downloaded.rootDir);

    expect(downloaded.kind).toBe('archive');
    expect(skills).toHaveLength(1);
    expect(skills[0]!.name).toBe('zip-url-skill');

    rmSync(downloaded.tempDir, { recursive: true, force: true });
  });

  it('keeps the executable bit of zip archive entries', async () => {
    const zipPath = join(testDir, 'exec.zip');
    writeFileSync(
      zipPath,
      createZip([
        {
          path: 'repo-main/SKILL.md',
          contents: '---\nname: exec-skill\ndescription: Exec skill\n---\n',
        },
        { path: 'repo-main/scripts/run.sh', contents: '#!/bin/sh\n', unixMode: 0o106777 },
      ])
    );
    mockFetchFile(zipPath);

    const downloaded = await downloadSource('https://internal.example.com/download');
    const mode = (path: string) => statSync(join(downloaded.rootDir, path)).mode & 0o7777;

    // Windows has no POSIX executable bit, so only check modes elsewhere.
    if (process.platform !== 'win32') {
      expect(mode('scripts/run.sh')).toBe(0o755 & ~process.umask());
      expect(mode('SKILL.md') & 0o111).toBe(0);
    }

    rmSync(downloaded.tempDir, { recursive: true, force: true });
  });

  it('reads unflagged zip names as UTF-8 only when a Unix tool wrote valid UTF-8', () => {
    const contents = 'x';
    const archive = createZip([
      { path: 'demo/références/日本語.md', contents },
      { path: Buffer.from('demo/latin-\x81.md', 'latin1'), contents },
      { path: 'demo/é.md', contents, hostSystem: 0 },
    ]);

    const { files } = readZipArchive(archive, { maxExtractedBytes: 1024, maxEntries: 10 });

    expect([...files.keys()]).toEqual([
      'demo/références/日本語.md',
      'demo/latin-ü.md',
      'demo/├⌐.md',
    ]);
  });

  it('reports archive file count limit errors instead of treating the archive as unsupported', async () => {
    const zipPath = join(testDir, 'too-many-files.zip');
    writeFileSync(
      zipPath,
      createZip([
        {
          path: 'repo-main/skills/limited/SKILL.md',
          contents: '---\nname: limited\ndescription: Limited\n---\n',
        },
        { path: 'repo-main/skills/limited/extra.txt', contents: 'extra' },
      ])
    );
    mockFetchFile(zipPath);
    vi.stubEnv('SKILLS_EXTRACT_MAX_FILES', '1');

    await expect(downloadSource('https://internal.example.com/download')).rejects.toThrow(
      'Archive contains too many files'
    );
  });

  it('rejects dot-prefixed Windows drive paths in tar archive downloads', async () => {
    const writeTarEntry = (name: string, contents: string): Buffer => {
      const isDir = name.endsWith('/');
      const body = isDir ? Buffer.alloc(0) : Buffer.from(contents);
      const header = Buffer.alloc(512);
      header.write(name, 0, 100, 'utf8');
      header.write(isDir ? '0000755\0' : '0000644\0', 100, 8, 'ascii');
      header.write('0000000\0', 108, 8, 'ascii');
      header.write('0000000\0', 116, 8, 'ascii');
      header.write(body.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
      header.write('00000000000\0', 136, 12, 'ascii');
      header.fill(' ', 148, 156);
      header[156] = (isDir ? '5' : '0').charCodeAt(0);
      header.write('ustar\0', 257, 6, 'ascii');
      header.write('00', 263, 2, 'ascii');
      let sum = 0;
      for (const byte of header) sum += byte;
      header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
      const pad = (512 - (body.length % 512)) % 512;
      return Buffer.concat([header, body, Buffer.alloc(pad)]);
    };

    for (const unsafePath of ['./C:/evil.txt', '././D:evil.txt', '.\\C:\\evil.txt', './C:/']) {
      const tarPath = join(testDir, 'unsafe.tar');
      writeFileSync(
        tarPath,
        Buffer.concat([
          writeTarEntry('./SKILL.md', '---\nname: ok\ndescription: ok\n---\n'),
          writeTarEntry(unsafePath, 'evil'),
          Buffer.alloc(1024),
        ])
      );
      mockFetchFile(tarPath);

      let caught: unknown;
      try {
        await downloadSource('https://internal.example.com/download');
      } catch (error) {
        caught = error;
      }
      expect(diagnostics.SKILLS_ARCHIVE_UNSAFE_PATH.is(caught), unsafePath).toBe(true);
    }
  });

  describe('environment limits', () => {
    const invalidValues = [
      undefined,
      '',
      '   ',
      '0',
      '-5',
      'NaN',
      'Infinity',
      '50MB',
      '10m',
      '12.5',
      '10abc',
      '1e3',
      '0x10',
      '+10',
      ' 10 ',
      '9007199254740992',
    ];
    const entries = [
      {
        path: 'repo/SKILL.md',
        contents: '---\nname: limit-test\ndescription: A skill for download limit checks\n---\n',
      },
      { path: 'repo/notes.txt', contents: 'Some notes for the skill.\n'.repeat(3) },
      { path: 'repo/examples.txt', contents: 'An example for the skill.\n'.repeat(3) },
    ];
    const zip = createZip(entries);
    const extractedBytes = entries.reduce(
      (total, entry) => total + Buffer.byteLength(entry.contents),
      0
    );

    beforeEach(() => {
      vi.stubEnv('SKILLS_DOWNLOAD_MAX_BYTES', undefined);
      vi.stubEnv('SKILLS_EXTRACT_MAX_BYTES', undefined);
      vi.stubEnv('SKILLS_EXTRACT_MAX_FILES', undefined);
      const zipPath = join(testDir, 'limits.zip');
      writeFileSync(zipPath, zip);
      mockFetchFile(zipPath);
    });

    async function downloadZip(options: DownloadSourceOptions): Promise<void> {
      const downloaded = await downloadSource('https://internal.example.com/download', options);
      try {
        expect(downloaded.kind).toBe('archive');
      } finally {
        rmSync(downloaded.tempDir, { recursive: true, force: true });
      }
    }

    it('ignores invalid SKILLS_DOWNLOAD_MAX_BYTES', async () => {
      for (const value of [...invalidValues, '1MB']) {
        vi.stubEnv('SKILLS_DOWNLOAD_MAX_BYTES', value);
        await expect
          .soft(downloadZip({ downloadMaxBytes: 64 }), JSON.stringify(value))
          .rejects.toSatisfy(
            (error: unknown) =>
              diagnostics.SKILLS_DOWNLOAD_TOO_LARGE.is(error) &&
              error.message.includes('larger than 64 bytes.')
          );
      }
    });

    it('honours valid SKILLS_DOWNLOAD_MAX_BYTES', async () => {
      vi.stubEnv('SKILLS_DOWNLOAD_MAX_BYTES', String(zip.length));
      await downloadZip({ downloadMaxBytes: 64 });
    });

    it('ignores invalid SKILLS_EXTRACT_MAX_BYTES', async () => {
      for (const value of [...invalidValues, '1MB']) {
        vi.stubEnv('SKILLS_EXTRACT_MAX_BYTES', value);
        await expect
          .soft(downloadZip({ extractMaxBytes: 64 }), JSON.stringify(value))
          .rejects.toSatisfy(
            (error: unknown) =>
              diagnostics.SKILLS_ARCHIVE_TOO_LARGE.is(error) &&
              error.message.includes('more than 64 bytes.')
          );
      }
    });

    it('honours valid SKILLS_EXTRACT_MAX_BYTES', async () => {
      vi.stubEnv('SKILLS_EXTRACT_MAX_BYTES', String(extractedBytes));
      await downloadZip({ extractMaxBytes: 64 });
    });

    it('ignores invalid SKILLS_EXTRACT_MAX_FILES', async () => {
      for (const value of [...invalidValues, '1file']) {
        vi.stubEnv('SKILLS_EXTRACT_MAX_FILES', value);
        await expect
          .soft(downloadZip({ extractMaxFiles: 2 }), JSON.stringify(value))
          .rejects.toSatisfy(
            (error: unknown) =>
              diagnostics.SKILLS_ARCHIVE_TOO_MANY_FILES.is(error) &&
              error.message.includes('Maximum is 2.')
          );
      }
    });

    it('honours valid SKILLS_EXTRACT_MAX_FILES', async () => {
      vi.stubEnv('SKILLS_EXTRACT_MAX_FILES', '3');
      await downloadZip({ extractMaxFiles: 2 });
    });
  });

  it.each(['zip', 'tar'] as const)(
    'deterministically rejects duplicate, case-colliding, and file/dir colliding paths in %s archives',
    async (format) => {
      const skillEntry = {
        path: 'demo/SKILL.md',
        contents: '---\nname: demo\ndescription: Demo\n---\n',
      };
      const cases = [
        {
          label: 'exact duplicate',
          entries: [
            skillEntry,
            { path: 'demo/guide.md', contents: 'first' },
            { path: 'demo/guide.md', contents: 'second' },
          ],
          expectedText: 'demo/guide.md (duplicate archive entry)',
        },
        {
          label: 'case-colliding',
          entries: [
            skillEntry,
            { path: 'demo/Guide.md', contents: 'first' },
            { path: 'demo/guide.md', contents: 'second' },
          ],
          expectedText: 'demo/guide.md (collides with demo/Guide.md)',
        },
        {
          label: 'file vs directory',
          entries: [
            skillEntry,
            { path: 'demo/guide', contents: 'file' },
            { path: 'demo/Guide/notes.md', contents: 'nested' },
          ],
          expectedText: 'demo/Guide/notes.md (collides with demo/guide)',
        },
        {
          label: 'directory vs file',
          entries: [
            skillEntry,
            { path: 'demo/Guide/notes.md', contents: 'nested' },
            { path: 'demo/guide', contents: 'file' },
          ],
          expectedText: 'demo/guide (collides with demo/Guide/notes.md)',
        },
      ];

      for (const { label, entries, expectedText } of cases) {
        const archivePath = join(testDir, `collision-${label.replace(/\s+/g, '-')}.${format}`);
        writeFileSync(archivePath, format === 'zip' ? createZip(entries) : createTar(entries));
        mockFetchFile(archivePath);

        const error = await downloadSource('https://internal.example.com/download').catch(
          (err: unknown) => err
        );
        expect(diagnostics.SKILLS_ARCHIVE_UNSAFE_PATH.is(error), `${format}: ${label}`).toBe(true);
        expect((error as Error).message, `${format}: ${label}`).toContain(expectedText);
      }

      if (format === 'zip') {
        const deepPath = `${'a/'.repeat(200)}file.md`;
        const longPath = `demo/${'x'.repeat(4200)}.md`;
        for (const [label, path, expectedText] of [
          ['deep path', deepPath, '(path too deep)'],
          ['long path', longPath, '(path too long)'],
        ] as const) {
          let caught: unknown;
          try {
            readZipArchive(createZip([{ path, contents: 'x' }]), {
              maxExtractedBytes: 1024,
              maxEntries: 10,
            });
          } catch (error) {
            caught = error;
          }
          expect(diagnostics.SKILLS_ARCHIVE_UNSAFE_PATH.is(caught), label).toBe(true);
          expect((caught as Error).message, label).toContain(expectedText);
        }
      }
    }
  );

  it('counts tar directory entries toward the archive entry limit', async () => {
    const archiveRoot = join(testDir, 'directory-limit');
    const skillDir = join(archiveRoot, 'repo-main', 'skills', 'limited');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: limited\ndescription: Limited\n---\n');

    const archivePath = join(testDir, 'directory-limit.tgz');
    await tar.c({ cwd: archiveRoot, gzip: true, file: archivePath }, ['repo-main']);
    mockFetchFile(archivePath);
    vi.stubEnv('SKILLS_EXTRACT_MAX_FILES', '1');

    let downloadedTempDir: string | undefined;
    try {
      const downloaded = await downloadSource('https://internal.example.com/download');
      downloadedTempDir = downloaded.tempDir;
      expect.fail('expected archive entry limit error');
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain('Archive contains too many files');
    } finally {
      if (downloadedTempDir) {
        rmSync(downloadedTempDir, { recursive: true, force: true });
      }
    }
  });
});
