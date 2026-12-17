import { once } from 'node:events';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installSkills } from '../src/index.ts';
import { getSkillFromLock } from '../src/lock/global.ts';
import { createTestHomeEnvironment, runCliAsync } from '../src/utils/test-utils.ts';

function skillContent(version: string): string {
  return `---\nname: scope-skill\ndescription: Update regression\n---\n\n# ${version}\n`;
}

describe('global update agent selection', () => {
  let root: string;
  let home: string;
  let project: string;
  let server: Server;
  let sourceUrl: string;
  let version: string;
  let externalGrokSkill: string;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'skills-update-global-'));
    home = join(root, 'home');
    project = join(root, 'project');
    mkdirSync(join(home, '.codex'), { recursive: true });
    mkdirSync(project);
    const externalGrokHome = join(root, 'external-grok');
    externalGrokSkill = join(externalGrokHome, 'skills', 'scope-skill');
    mkdirSync(externalGrokSkill, { recursive: true });
    writeFileSync(join(externalGrokSkill, 'SKILL.md'), 'external sentinel\n');
    vi.stubEnv('GROK_HOME', externalGrokHome);
    version = 'v1';
    server = createServer((request, response) => {
      if (request.url === '/.well-known/agent-skills/index.json') {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(
          JSON.stringify({
            skills: [
              { name: 'scope-skill', description: 'Update regression', files: ['SKILL.md'] },
            ],
          })
        );
      } else if (request.url === '/.well-known/agent-skills/scope-skill/SKILL.md') {
        response.writeHead(200, { 'Content-Type': 'text/plain' });
        response.end(skillContent(version));
      } else {
        response.writeHead(404);
        response.end();
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    sourceUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  });

  it('refreshes both global copies of a well-known skill installed through the API', async () => {
    const env = createTestHomeEnvironment(home);
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);

    const expectCopies = (expected: string) => {
      for (const base of ['.agents', '.claude']) {
        const dir = join(home, base, 'skills', 'scope-skill');
        expect(lstatSync(dir).isDirectory()).toBe(true);
        expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8'), dir).toBe(skillContent(expected));
      }
    };

    await installSkills(sourceUrl, {
      cwd: project,
      scope: 'global',
      agents: ['codex', 'claude-code'],
      mode: 'copy',
    });
    expectCopies('v1');

    version = 'v2';
    const update = await runCliAsync(['update', '-g', '-y'], project, env);
    expect(update.exitCode, update.stdout + update.stderr).toBe(0);
    expectCopies('v2');
    expect((await getSkillFromLock('scope-skill'))?.installMode).toBe('copy');
  });

  it.each(['agent context'])(
    'updates installed files without unsupported targets when detecting %s',
    async (detected) => {
      if (detected === 'eve and codex') {
        mkdirSync(join(project, 'agent'));
        writeFileSync(
          join(project, 'package.json'),
          JSON.stringify({ dependencies: { eve: '1' } })
        );
      }
      const env = { HOME: home, ...(detected === 'agent context' ? { CODEX_CI: '1' } : {}) };
      const add = await runCliAsync(
        ['add', sourceUrl, '-g', '-y', '--agent', 'codex', '--copy'],
        project,
        env
      );
      expect(add.exitCode, add.stdout + add.stderr).toBe(0);

      const installed = join(home, '.agents', 'skills', 'scope-skill', 'SKILL.md');
      const lock = join(home, '.local', 'state', 'skills', '.skill-lock.json');
      const originalDigest = JSON.parse(readFileSync(lock, 'utf-8')).skills['scope-skill']
        .wellKnownDigest;
      expect(readFileSync(installed, 'utf-8')).toContain('# v1');

      // Remove the canonical folder so update falls back to automatic agent selection.
      rmSync(join(home, '.agents', 'skills', 'scope-skill'), { recursive: true, force: true });
      version = 'v2';
      const update = await runCliAsync(['update', '-g', '-y'], project, env);
      const output = update.stdout + update.stderr;

      expect(update.exitCode, output).toBe(0);
      expect(output).toContain('Updated scope-skill');
      expect(output).not.toContain('does not support global skill installation');
      if (detected === 'eve and codex') {
        const notices = output.match(/Skipping [^\r\n]+: no global skills directory/g);
        expect(notices).toHaveLength(1);
        expect(notices?.[0]).toMatch(/\bEve\b/);
      } else {
        expect(output).not.toContain('no global skills directory');
      }
      expect(readFileSync(installed, 'utf-8')).toContain('# v2');
      expect(lstatSync(externalGrokSkill).isSymbolicLink()).toBe(false);
      expect(readFileSync(join(externalGrokSkill, 'SKILL.md'), 'utf-8')).toBe(
        'external sentinel\n'
      );
      expect(
        JSON.parse(readFileSync(lock, 'utf-8')).skills['scope-skill'].wellKnownDigest
      ).not.toBe(originalDigest);
    },
    30000
  );
});
