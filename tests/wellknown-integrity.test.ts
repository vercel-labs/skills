import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WellKnownProvider } from '../src/sources/wellknown.ts';
import { createZip } from './fixtures/zip.ts';

const origin = 'https://skills.example.com';
const content = '---\nname: example\ndescription: Example skill.\n---\n# Example';

function serveIndexes(
  options: { type?: 'skill-md' | 'archive'; valid?: boolean; v2?: boolean } = {}
) {
  const bytes =
    options.type === 'archive' ? createZip([{ path: 'SKILL.md', contents: content }]) : content;
  const digest = options.valid
    ? `sha256:${createHash('sha256').update(bytes).digest('hex')}`
    : `sha256:${'0'.repeat(64)}`;
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input);
    if (url === `${origin}/.well-known/agent-skills/index.json`) {
      if (options.v2 === false) return new Response(null, { status: 404 });
      return Response.json({
        $schema: 'https://schemas.agentskills.io/discovery/0.2.0/schema.json',
        skills: [
          {
            name: 'example',
            description: 'Example',
            type: options.type ?? 'skill-md',
            url: '/artifact',
            digest,
          },
        ],
      });
    }
    if (url === `${origin}/.well-known/skills/index.json`) {
      return Response.json({
        skills: [{ name: 'example', description: 'Example', files: ['SKILL.md'] }],
      });
    }
    if (url === `${origin}/artifact`) return new Response(bytes);
    if (url === `${origin}/.well-known/skills/example/SKILL.md`) return new Response(content);
    return new Response(null, { status: 404 });
  });
}

afterEach(() => vi.restoreAllMocks());

describe('well-known integrity failures', () => {
  it.each(['skill-md', 'archive'] as const)(
    'retries %s artifact once with Accept-Encoding: identity on digest mismatch and succeeds when digest matches',
    async (type) => {
      const validBytes =
        type === 'archive' ? createZip([{ path: 'SKILL.md', contents: content }]) : content;
      const staleBytes =
        type === 'archive'
          ? createZip([{ path: 'SKILL.md', contents: `${content}\n# Stale` }])
          : `${content}\n# Stale`;
      const expectedDigest = `sha256:${createHash('sha256').update(validBytes).digest('hex')}`;

      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input);
        if (url === `${origin}/.well-known/agent-skills/index.json`) {
          return Response.json({
            $schema: 'https://schemas.agentskills.io/discovery/0.2.0/schema.json',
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
          if (headers.get('accept-encoding') === 'identity') {
            return new Response(validBytes);
          }
          return new Response(staleBytes);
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
    const fetchSpy = serveIndexes({ type: 'archive', valid: false });

    await expect(new WellKnownProvider().fetchAllSkills(origin)).rejects.toThrow(
      /digest mismatch.*example/i
    );

    const artifactCalls = fetchSpy.mock.calls.filter(
      ([url]) => String(url) === `${origin}/artifact`
    );
    expect(artifactCalls).toHaveLength(2);
    expect(new Headers(artifactCalls[1]?.[1]?.headers).get('accept-encoding')).toBe('identity');
  });
});
