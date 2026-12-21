import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getSkillFolderHashFromTree,
  resetRepoTreeAuthState,
  tryBlobInstall,
  type RepoTree,
} from '../src/sources/blob.ts';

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

  it('resolves folder hashes case-insensitively when unique and returns null when ambiguous', () => {
    const uniqueTree: RepoTree = {
      sha: 'root-sha',
      branch: 'main',
      tree: [
        { path: 'logs-support', type: 'tree', sha: 'folder-sha' },
        { path: 'logs-support/skill.md', type: 'blob', sha: 'blob-sha' },
      ],
    };
    expect(getSkillFolderHashFromTree(uniqueTree, 'logs-support/skill.md')).toBe('folder-sha');
    expect(getSkillFolderHashFromTree(uniqueTree, 'logs-support/SKILL.md')).toBe('folder-sha');
    expect(getSkillFolderHashFromTree(uniqueTree, 'Logs-Support/SKILL.md')).toBe('folder-sha');
    expect(getSkillFolderHashFromTree(uniqueTree, 'skill.md')).toBe('root-sha');

    const ambiguousTree: RepoTree = {
      sha: 'root-sha',
      branch: 'main',
      tree: [
        { path: 'logs-support', type: 'tree', sha: 'lower-sha' },
        { path: 'Logs-Support', type: 'tree', sha: 'title-sha' },
      ],
    };
    expect(getSkillFolderHashFromTree(ambiguousTree, 'LOGS-SUPPORT/SKILL.md')).toBeNull();
    expect(getSkillFolderHashFromTree(ambiguousTree, 'logs-support/SKILL.md')).toBe('lower-sha');
  });
});
