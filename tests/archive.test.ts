import { describe, expect, it } from 'vitest';
import { readZipArchive } from '../src/sources/archive.ts';
import { createZip } from './fixtures/zip.ts';

describe('readZipArchive', () => {
  it('rejects long unsafe paths with repeated unterminated escapes in linear time', () => {
    const unsafePath = '../' + '\x1b]\x1bP\x1b^\x1b_'.repeat(7_500) + 'SKILL.md';
    const archive = createZip([{ path: unsafePath, contents: '# unsafe' }]);

    let thrown: unknown;
    const start = performance.now();
    try {
      readZipArchive(archive, {
        maxExtractedBytes: 1024,
        maxEntries: 10,
      });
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
});
