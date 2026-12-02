import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runCliAsync } from '../src/utils/test-utils.ts';

describe('skills find search failures', () => {
  const server = createServer((request, response) => {
    const query = new URL(request.url ?? '/', 'http://localhost').searchParams.get('q');
    const skills =
      query === 'react'
        ? [{ id: 'example/skills/react', name: 'react', source: 'example/skills', installs: 1 }]
        : [];
    response.writeHead(query === 'failure' ? 503 : 200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ skills }));
  });

  beforeAll(async () => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
  });

  afterAll(async () => {
    const closed = once(server, 'close');
    server.close();
    await closed;
  });

  function find(query: string) {
    const { port } = server.address() as AddressInfo;
    return runCliAsync(['find', query], undefined, { SKILLS_API_URL: `http://127.0.0.1:${port}` });
  }

  it.each(['failure', 'empty failure'])(
    'exits with code 1 for a failed search: %s',
    async (query) => {
      const result = await find(query);

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toMatch(/SKILLS_SEARCH_FAILED.*HTTP 503/);
      expect(result.stdout).not.toContain('No skills found');
    }
  );

  it('exits with code 0 when the API returns an empty result', async () => {
    const result = await find('empty');

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('No skills found');
    expect(result.stderr).toBe('');
  });

  it('keeps partial matches from successful requests when another request fails', async () => {
    const result = await find('react failure');

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Partial matches');
    expect(result.stdout).toContain('example/skills@react');
    expect(result.stderr).toBe('');
  });
});
