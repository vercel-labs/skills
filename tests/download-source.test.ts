import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as tar from 'tar';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { diagnostics } from '../src/diagnostics.ts';
import { discoverSkills } from '../src/skills/discovery.ts';
import { downloadSource, type DownloadSourceOptions } from '../src/sources/download.ts';
import { createZip } from './fixtures/zip.ts';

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

  it('rejects zip entries that share one file name on case-insensitive systems', async ({ skip }) => {
    writeFileSync(join(testDir, 'case-probe'), '');
    skip(!existsSync(join(testDir, 'CASE-PROBE')), 'file names are case-sensitive here');
    const archivePath = join(testDir, 'names.zip');
    writeFileSync(
      archivePath,
      createZip([
        { path: 'demo/SKILL.md', contents: '---\nname: demo\ndescription: Demo\n---\n' },
        { path: 'demo/Guide.md', contents: 'first' },
        { path: 'demo/guide.md', contents: 'second' },
      ])
    );
    mockFetchFile(archivePath);

    await expect(downloadSource('https://internal.example.com/download')).rejects.toMatchObject({
      code: 'SKILLS_ARCHIVE_NAME_COLLISION',
    });
  });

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
