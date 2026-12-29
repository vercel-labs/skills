import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@clack/prompts', () => {
  const noop = () => {};
  return {
    intro: noop,
    outro: noop,
    cancel: noop,
    note: vi.fn(),
    confirm: vi.fn().mockResolvedValue(true),
    multiselect: vi.fn().mockResolvedValue(['research']),
    select: vi.fn().mockResolvedValue(false),
    isCancel: (value: unknown) => typeof value === 'symbol',
    log: {
      info: noop,
      message: vi.fn(),
      warn: noop,
      error: vi.fn(),
      step: noop,
      success: noop,
    },
    spinner: () => ({ start: noop, stop: noop, clear: noop, message: noop }),
  };
});
vi.mock('../src/agents/detect.ts', () => ({
  detectAgent: vi.fn().mockResolvedValue({ isAgent: false, agent: { name: 'none' } }),
  getAgentType: vi.fn(),
}));
vi.mock('../src/agents/definitions.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/agents/definitions.ts')>();
  return { ...actual, detectInstalledAgents: vi.fn().mockResolvedValue(['claude-code']) };
});

import * as prompts from '@clack/prompts';
import * as installer from '../src/agents/installer.ts';
import { runAdd, type AddOptions } from '../src/commands/add/add.ts';
import { updateProjectSkills } from '../src/commands/update/update.ts';
import { readLocalLock } from '../src/lock/local.ts';

const baseUrl = 'https://skills.example.com';
const content = '---\nname: remote-eve\ndescription: Remote Eve fixture\n---\n# Remote fixture\n';
let remoteContent: string;
let project: string;
let originalCwd: string;

function location(subagent?: string): string {
  return subagent
    ? join(project, 'agent', 'subagents', subagent, 'skills', 'remote-eve', 'SKILL.md')
    : join(project, 'agent', 'skills', 'remote-eve', 'SKILL.md');
}

async function install(options: AddOptions = {}): Promise<void> {
  await runAdd([baseUrl], { agent: ['eve'], copy: true, yes: true, ...options });
}

beforeEach(async () => {
  vi.clearAllMocks();
  remoteContent = content;
  vi.stubEnv('DISABLE_TELEMETRY', '1');
  process.exitCode = undefined;
  project = await mkdtemp(join(tmpdir(), 'wellknown-eve-'));
  originalCwd = process.cwd();
  process.chdir(project);
  await mkdir(join(project, 'agent', 'subagents', 'research'), { recursive: true });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/.well-known/skills/index.json')) {
        return Response.json({
          skills: [
            {
              name: 'remote-eve',
              description: 'Remote Eve fixture',
              files: ['SKILL.md', 'references/note.md'],
            },
          ],
        });
      }
      if (url.endsWith('/.well-known/skills/remote-eve/SKILL.md'))
        return new Response(remoteContent);
      if (url.endsWith('/.well-known/skills/remote-eve/references/note.md'))
        return new Response('Reference fixture\n');
      return new Response(null, { status: 404 });
    })
  );
});

afterEach(async () => {
  process.chdir(originalCwd);
  process.exitCode = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(project, { recursive: true, force: true });
});

describe('well-known Eve subagents', () => {
  it('offers the existing subagent selection in interactive mode', async () => {
    await install({ yes: false });
    expect(prompts.multiselect).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Where should Eve skills be installed?' })
    );
    expect(await readFile(location('research'), 'utf8')).toContain('# Remote fixture');
    expect(existsSync(location())).toBe(false);
  });

  it('skips the Eve subagent prompt on global interactive installs', async () => {
    await install({ yes: false, global: true });
    expect(prompts.multiselect).not.toHaveBeenCalled();
    expect(prompts.log.error).toHaveBeenCalledWith(
      expect.stringContaining('Eve does not support global skill installation')
    );
    expect(process.exitCode).toBe(1);
    expect(existsSync(location())).toBe(false);
    expect(existsSync(location('research'))).toBe(false);
  });

  it('rejects --subagent via well-known when config.agents excludes Eve before downloading', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      process.exitCode = code;
      throw new Error('process.exit called');
    }) as never);

    await expect(
      install({
        agent: ['universal'],
        subagent: ['research'],
        config: { agents: { exclude: ['eve'] } },
      })
    ).rejects.toThrow('process.exit called');

    expect(exit).toHaveBeenCalledWith(1);
    expect(prompts.log.error).toHaveBeenCalledWith(
      expect.stringContaining('Not allowed by config.agents: eve')
    );
    expect(existsSync(location('research'))).toBe(false);
    expect(existsSync(join(project, 'skills-lock.json'))).toBe(false);
    expect(existsSync(location())).toBe(false);
  });

  it('keeps locked subagents across a restricted restore and the next update', async () => {
    await install({ subagent: ['research'] });
    // An explicit subagent copy counts even when its agent is not auto-detected.
    const reportOutdated = vi.fn();
    const checked = await updateProjectSkills({ reportOutdated });
    expect(checked).toMatchObject({ foundCount: 1, failCount: 0 });
    expect(reportOutdated).not.toHaveBeenCalled();
    await rm(dirname(location('research')), { recursive: true });

    for (const version of ['v2', 'v3']) {
      remoteContent = content + version;
      await updateProjectSkills({ yes: true, config: { agents: { include: ['codex'] } } });

      expect(await readFile(join(project, '.agents/skills/remote-eve/SKILL.md'), 'utf8')).toBe(
        remoteContent
      );
      expect(existsSync(location('research'))).toBe(false);
      expect((await readLocalLock(project)).skills['remote-eve']?.subagents).toEqual(['research']);
    }
  });

  it('refreshes only existing subagents alongside a shared install when Eve is excluded', async () => {
    await install({ agent: ['codex', 'eve'], copy: false, subagent: ['research', 'writing'] });
    await rm(dirname(location('writing')), { recursive: true });
    remoteContent += 'v2\n';

    await updateProjectSkills({ yes: true, config: { agents: { exclude: ['eve'] } } });

    expect(await readFile(location('research'), 'utf8')).toBe(remoteContent);
    expect(existsSync(location('writing'))).toBe(false);
    expect((await readLocalLock(project)).skills['remote-eve']?.subagents).toEqual([
      'research',
      'writing',
    ]);
  });

  it('records only Eve targets that installed successfully', async () => {
    const actual = installer.installWellKnownSkillForAgent;
    vi.spyOn(installer, 'installWellKnownSkillForAgent').mockImplementation(
      async (skill, agent, options) => {
        if (options?.subagent === 'blocked')
          return { success: false, path: '', mode: 'copy', error: 'Fixture target failure' };
        return actual(skill, agent, options);
      }
    );
    await install({ subagent: ['research', 'blocked'] });
    expect((await readLocalLock(project)).skills['remote-eve']?.subagents).toEqual(['research']);
    expect(existsSync(location('blocked'))).toBe(false);
  });
});
