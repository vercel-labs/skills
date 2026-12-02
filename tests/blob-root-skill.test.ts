import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { resetRepoTreeAuthState, tryBlobInstall } from '../src/sources/blob.ts';
import { computeSkillFolderHash } from '../src/lock/local.ts';

const ROOT_SKILL_MD = `---
name: eve
description: Build durable backend AI agents with the eve framework.
---
# eve
`;

function okResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function textResponse(body: string): Response {
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/plain' },
  });
}

function blobSha(contents: string): string {
  return createHash('sha1')
    .update(`blob ${Buffer.byteLength(contents, 'utf8')}\0`)
    .update(contents, 'utf8')
    .digest('hex');
}

describe('tryBlobInstall', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    resetRepoTreeAuthState();
    originalFetch = globalThis.fetch;
    fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('bypasses ref-agnostic snapshots when an explicit ref is requested', async () => {
    const result = await tryBlobInstall('vercel-labs/skills', {
      ref: '66a7b901aad3b30f541f646199ff0df3050b764b',
      skillFilter: 'find-skills',
    });

    expect(result).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not install the full repository snapshot for a root SKILL.md', async () => {
    fetchMock
      .mockResolvedValueOnce(
        okResponse({
          sha: 'root-tree-sha',
          tree: [
            { path: 'SKILL.md', type: 'blob', sha: blobSha(ROOT_SKILL_MD) },
            { path: 'packages/eve/src/index.ts', type: 'blob', sha: 'package-sha' },
            { path: 'docs/introduction.mdx', type: 'blob', sha: 'docs-sha' },
          ],
        })
      )
      .mockResolvedValueOnce(textResponse(ROOT_SKILL_MD))
      .mockResolvedValueOnce(
        okResponse({
          hash: 'full-repo-hash',
          files: [
            { path: 'SKILL.md', contents: ROOT_SKILL_MD },
            { path: 'packages/eve/src/index.ts', contents: 'export {}' },
            { path: 'docs/introduction.mdx', contents: '# Intro' },
          ],
        })
      );

    const result = await tryBlobInstall('vercel/eve');

    expect(result).not.toBeNull();
    expect(result!.skills).toHaveLength(1);
    expect(result!.skills[0]!.files).toEqual([{ path: 'SKILL.md', contents: ROOT_SKILL_MD }]);
    expect(result!.skills[0]!.snapshotHash).not.toBe('full-repo-hash');
  });

  it('keeps supporting files for nested skill snapshots', async () => {
    const nestedSkillMd = `---
name: nested
description: Nested skill.
---
# Nested
`;

    fetchMock
      .mockResolvedValueOnce(
        okResponse({
          sha: 'root-tree-sha',
          tree: [
            { path: 'skills/nested/SKILL.md', type: 'blob', sha: blobSha(nestedSkillMd) },
            { path: 'skills/nested/reference.md', type: 'blob', sha: blobSha('# Reference') },
          ],
        })
      )
      .mockResolvedValueOnce(textResponse(nestedSkillMd))
      .mockResolvedValueOnce(
        okResponse({
          hash: 'nested-snapshot-hash',
          files: [
            { path: 'SKILL.md', contents: nestedSkillMd },
            { path: 'reference.md', contents: '# Reference' },
          ],
        })
      );

    const result = await tryBlobInstall('vercel-labs/agent-skills');

    expect(result).not.toBeNull();
    expect(result!.skills[0]!.files.map((file) => file.path)).toEqual(['SKILL.md', 'reference.md']);
    // Recorded as computedHash, so it must match what check/update compute on disk,
    // not the server's hash.
    const dir = mkdtempSync(join(tmpdir(), 'blob-hash-'));
    try {
      for (const file of result!.skills[0]!.files)
        writeFileSync(join(dir, file.path), file.contents);
      expect(result!.skills[0]!.snapshotHash).not.toBe('nested-snapshot-hash');
      expect(result!.skills[0]!.snapshotHash).toBe(await computeSkillFolderHash(dir));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back when a nested snapshot omits an installable repository file', async () => {
    const nestedSkillMd = `---
name: nested
description: Nested skill with a binary resource.
---
# Nested
`;

    fetchMock
      .mockResolvedValueOnce(
        okResponse({
          sha: 'root-tree-sha',
          tree: [
            { path: 'skills/nested/SKILL.md', type: 'blob', sha: blobSha(nestedSkillMd) },
            {
              path: 'skills/nested/references/example.png',
              type: 'blob',
              sha: 'image-sha',
            },
          ],
        })
      )
      .mockResolvedValueOnce(textResponse(nestedSkillMd))
      .mockResolvedValueOnce(
        okResponse({
          hash: 'incomplete-snapshot-hash',
          files: [{ path: 'SKILL.md', contents: nestedSkillMd }],
        })
      );

    await expect(tryBlobInstall('vercel-labs/agent-skills')).resolves.toBeNull();
  });

  it('does not require files excluded by the clone installer', async () => {
    const nestedSkillMd = `---
name: nested
description: Nested skill with excluded source metadata.
---
# Nested
`;

    fetchMock
      .mockResolvedValueOnce(
        okResponse({
          sha: 'root-tree-sha',
          tree: [
            { path: 'skills/nested/SKILL.md', type: 'blob', sha: blobSha(nestedSkillMd) },
            { path: 'skills/nested/metadata.json', type: 'blob', sha: 'metadata-sha' },
            {
              path: 'skills/nested/__pycache__/cache.pyc',
              type: 'blob',
              sha: 'cache-sha',
            },
          ],
        })
      )
      .mockResolvedValueOnce(textResponse(nestedSkillMd))
      .mockResolvedValueOnce(
        okResponse({
          hash: 'complete-installable-snapshot-hash',
          files: [{ path: 'SKILL.md', contents: nestedSkillMd }],
        })
      );

    const result = await tryBlobInstall('vercel-labs/agent-skills');

    expect(result).not.toBeNull();
    expect(result!.skills[0]!.files).toEqual([{ path: 'SKILL.md', contents: nestedSkillMd }]);
  });

  it('skips boolean and string metadata.internal skills', async () => {
    const skillMd = (name: string, internal: string) => `---
name: ${name}
description: ${name}.
metadata:
  internal: ${internal}
---
`;
    const publicSkillMd = `---
name: public-skill
description: Public skill.
---
# Public
`;

    fetchMock
      .mockResolvedValueOnce(
        okResponse({
          sha: 'root-tree-sha',
          tree: [
            { path: 'skills/bool-internal/SKILL.md', type: 'blob', sha: 'bool-sha' },
            { path: 'skills/string-internal/SKILL.md', type: 'blob', sha: 'string-sha' },
            { path: 'skills/public-skill/SKILL.md', type: 'blob', sha: blobSha(publicSkillMd) },
          ],
        })
      )
      .mockResolvedValueOnce(textResponse(skillMd('bool-internal', 'true')))
      .mockResolvedValueOnce(textResponse(skillMd('string-internal', '"true"')))
      .mockResolvedValueOnce(textResponse(publicSkillMd))
      .mockResolvedValueOnce(
        okResponse({
          hash: 'public-snapshot-hash',
          files: [{ path: 'SKILL.md', contents: publicSkillMd }],
        })
      );

    const result = await tryBlobInstall('vercel-labs/agent-skills');

    expect(result).not.toBeNull();
    expect(result!.skills.map((skill) => skill.name)).toEqual(['public-skill']);
  });
});
