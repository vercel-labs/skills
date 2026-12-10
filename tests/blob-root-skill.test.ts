import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetRepoTreeAuthState, tryBlobInstall } from '../src/sources/blob.ts';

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
});
