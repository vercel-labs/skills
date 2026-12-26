import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { format } from 'node:util';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as installer from '../src/agents/installer.ts';
import {
  checkWellKnownForUpdates,
  processWellKnownUpdates,
  runUpdate,
  updateGlobalSkills,
} from '../src/commands/update/update.ts';
import { addSkillToLock, getSkillFromLock } from '../src/lock/global.ts';
import {
  computeWellKnownSkillDigest,
  setWellKnownMaxIndexBytes,
  wellKnownProvider,
} from '../src/sources/wellknown.ts';
import { createTestHomeEnvironment } from '../src/utils/test-utils.ts';

const BASE_URL = 'https://skills.example.com/p/testpack';

const DIGEST_A = `sha256:${'a'.repeat(64)}`;
const DIGEST_B = `sha256:${'b'.repeat(64)}`;
const DIGEST_STALE = `sha256:${'0'.repeat(64)}`;

function skillMd(name: string, body: string): string {
  return `---\nname: ${name}\ndescription: ${name} description\n---\n${body}\n`;
}

const V1_CONTENTS: Record<string, string> = {
  'alpha-skill': skillMd('alpha-skill', '# Alpha v1'),
  'beta-skill': skillMd('beta-skill', '# Beta v1'),
};

function v1Index(names: string[]): unknown {
  return {
    skills: names.map((name) => ({
      name,
      description: `${name} description`,
      files: ['SKILL.md'],
    })),
  };
}

function v2Index(entries: Array<{ name: string; digest: string }>): unknown {
  return {
    $schema: 'https://schemas.agentskills.io/discovery/0.2.0/schema.json',
    skills: entries.map((entry) => ({
      name: entry.name,
      type: 'skill-md',
      description: `${entry.name} description`,
      url: `${BASE_URL}/.well-known/skills/${entry.name}/SKILL.md`,
      digest: entry.digest,
    })),
  };
}

function stubWellKnownServer(
  index: unknown | null,
  contents: Record<string, string> = V1_CONTENTS
): ReturnType<typeof vi.fn> {
  const mock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/.well-known/agent-skills/index.json')) {
      return new Response(null, { status: 404 });
    }
    if (url.endsWith('/.well-known/skills/index.json')) {
      if (index === null) return new Response(null, { status: 404 });
      return Response.json(index);
    }
    const match = url.match(/\/\.well-known\/skills\/([^/]+)\/SKILL\.md$/);
    if (match && contents[match[1]!]) {
      return new Response(contents[match[1]!]);
    }
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal('fetch', mock);
  return mock;
}

async function digestOf(name: string, contents = V1_CONTENTS): Promise<string> {
  stubWellKnownServer(v1Index(Object.keys(contents)), contents);
  const skills = await wellKnownProvider.fetchAllSkills(BASE_URL);
  const skill = skills.find((s) => s.installName === name);
  if (!skill) throw new Error(`fixture skill ${name} not fetched`);
  return computeWellKnownSkillDigest(skill);
}

afterEach(() => {
  setWellKnownMaxIndexBytes(undefined);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('checkWellKnownForUpdates', () => {
  it('surfaces oversized index diagnostics on update checks and ignores SKILLS_MAX_INDEX_SIZE', async () => {
    vi.stubEnv('SKILLS_MAX_INDEX_SIZE', '8MiB');
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('{}', {
            status: 200,
            headers: { 'content-length': String(2 * 1024 * 1024) },
          })
      )
    );

    const result = await checkWellKnownForUpdates(BASE_URL, [
      { name: 'alpha-skill', digest: 'sha256:whatever' },
    ]);
    expect(result.status).toBe('error');
    if (result.status !== 'error') return;
    expect(result.error).toContain('SKILLS_WELLKNOWN_INDEX_TOO_LARGE');
    expect(result.error).toContain('wellKnown.maxIndexSize');
  });

  it('honors configured runtime wellKnown.maxIndexSize on update checks', async () => {
    setWellKnownMaxIndexBytes(2 * 1024 * 1024);
    const oversizedV2 = JSON.stringify({
      ...v2Index([{ name: 'alpha-skill', digest: DIGEST_A }]),
      padding: 'x'.repeat(1024 * 1024),
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const href = String(input);
        if (href === `${BASE_URL}/.well-known/agent-skills/index.json`) {
          return new Response(oversizedV2, {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(null, { status: 404 });
      })
    );

    const result = await checkWellKnownForUpdates(BASE_URL, [
      { name: 'alpha-skill', digest: DIGEST_A },
    ]);
    expect(result).toEqual({ status: 'current', newSkills: [] });
  });

  it('sends the update-check header on index fetches', async () => {
    const mock = stubWellKnownServer(v2Index([{ name: 'alpha-skill', digest: DIGEST_A }]));
    await checkWellKnownForUpdates(BASE_URL, [{ name: 'alpha-skill', digest: DIGEST_A }]);
    const indexCall = mock.mock.calls.find((call) =>
      String(call[0]).endsWith('/.well-known/skills/index.json')
    );
    expect(indexCall).toBeDefined();
    const init = indexCall![1] as RequestInit;
    expect(new Headers(init.headers).get('X-Skills-Update-Check')).toBe('1');
  });

  it('does not report a skill as changed when its files cannot be downloaded', async () => {
    const betaDigest = await digestOf('beta-skill');
    const index = v1Index(['alpha-skill', 'beta-skill']) as {
      skills: Array<{ name: string; files: string[] }>;
    };
    index.skills[0]!.files.push('references/README.md');
    const items = [
      { name: 'alpha-skill', digest: DIGEST_STALE },
      { name: 'beta-skill', digest: betaDigest },
    ];
    // The stub serves only SKILL.md, so alpha's extra file returns 404.
    stubWellKnownServer(index);

    expect(await checkWellKnownForUpdates(BASE_URL, items)).toEqual({
      status: 'current',
      newSkills: [],
    });
    expect(await checkWellKnownForUpdates(BASE_URL, items.slice(0, 1))).toEqual({
      status: 'error',
    });
  });
});

describe('processWellKnownUpdates in check mode', () => {
  it('does not recommend the same installed artifact from another collection entry point', async () => {
    const home = mkdtempSync(join(tmpdir(), 'skills-wellknown-entry-points-'));
    for (const [name, value] of Object.entries(createTestHomeEnvironment(home))) {
      vi.stubEnv(name, value);
    }
    onTestFinished(() => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      rmSync(home, { recursive: true, force: true });
    });

    const root = 'https://skills.example.com';
    const artifacts = new Map<string, string>();
    const artifact = (name: string, path = '/' + name + '/SKILL.md') => {
      const url = root + path;
      const content = skillMd(name, path);
      artifacts.set(url, content);
      return {
        name,
        type: 'skill-md',
        description: name,
        url,
        digest: 'sha256:' + createHash('sha256').update(content).digest('hex'),
      };
    };
    const alpha = artifact('alpha');
    const beta = artifact('beta');
    const gamma = artifact('gamma');
    const delta = artifact('delta');
    const otherDelta = artifact('delta', '/other/delta/SKILL.md');
    const schema = 'https://schemas.agentskills.io/discovery/0.2.0/schema.json';
    const indexes = new Map([
      [
        root + '/.well-known/agent-skills/index.json',
        { $schema: schema, skills: [alpha, beta, gamma, delta] },
      ],
      [root + '/docs/.well-known/skills/index.json', { $schema: schema, skills: [beta] }],
      [
        root + '/other/.well-known/agent-skills/index.json',
        { $schema: schema, skills: [otherDelta] },
      ],
    ]);
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input);
      const index = indexes.get(url);
      if (index) return Response.json(index);
      const content = artifacts.get(url);
      return content ? new Response(content) : new Response(null, { status: 404 });
    });

    vi.resetModules();
    const { installSkills } = await import('../src/index.ts');
    const { updateGlobalSkills } = await import('../src/commands/update/update.ts');
    const installOptions = { scope: 'global', agents: ['universal'], telemetry: false } as const;
    expect(
      (await installSkills(root, { ...installOptions, skills: ['alpha'] })).installed
    ).toHaveLength(1);
    expect(
      (
        await installSkills(root + '/docs', {
          ...installOptions,
          skills: ['beta'],
          rename: { beta: 'my-beta' },
        })
      ).installed
    ).toHaveLength(1);
    expect(
      (
        await installSkills(root + '/other', {
          ...installOptions,
          skills: ['delta'],
          rename: { delta: 'other-delta' },
        })
      ).installed
    ).toHaveLength(1);

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    for (const filter of [{ skills: ['alpha'] }, { source: alpha.url }]) {
      log.mockClear();
      await updateGlobalSkills({ ...filter, reportOutdated: () => {} });
      const output = log.mock.calls.map(([line]) => line).join('\n');
      expect(output).toContain('2 new skill(s) available from this source:');
      expect(output).toContain('gamma, delta');
      expect(output).not.toContain('beta');
    }
  });

  it('reports only genuinely new names when checking one locked skill URL', async () => {
    const state = mkdtempSync(join(tmpdir(), 'skills-wellknown-check-'));
    vi.stubEnv('XDG_STATE_HOME', state);
    onTestFinished(() => {
      vi.unstubAllEnvs();
      rmSync(state, { recursive: true, force: true });
    });
    const alphaUrl = `${BASE_URL}/.well-known/skills/alpha-skill/SKILL.md`;
    const entry = {
      source: 'skills.example.com',
      sourceType: 'well-known',
      sourceBaseUrl: BASE_URL,
      sourceUrl: alphaUrl,
      skillFolderHash: '',
      wellKnownDigest: DIGEST_STALE,
    };
    await addSkillToLock('alpha-skill', entry);
    await addSkillToLock('my-beta', {
      ...entry,
      sourceBaseUrl: `${BASE_URL}/`,
      sourceUrl: `${BASE_URL}/previous-artifacts/beta-skill/SKILL.md`,
      skillName: 'beta-skill',
    });
    stubWellKnownServer(
      v2Index([
        { name: 'alpha-skill', digest: DIGEST_A },
        { name: 'beta-skill', digest: DIGEST_B },
        { name: 'gamma-skill', digest: DIGEST_A },
      ])
    );
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(installer, 'listInstalledSkills').mockResolvedValue([]);
    const outdated: string[] = [];
    await updateGlobalSkills({ source: alphaUrl, reportOutdated: (name) => outdated.push(name) });
    expect(outdated).toEqual(['alpha-skill']);
    const output = log.mock.calls.map(([line]) => line).join('\n');
    expect(output).toContain('1 new skill(s) available from this source:');
    expect(output).toContain('gamma-skill');
    expect(output).not.toContain('beta-skill');
  });

  it('counts a global well-known source that cannot be fetched as failed', async () => {
    const state = mkdtempSync(join(tmpdir(), 'skills-wellknown-fail-'));
    vi.stubEnv('XDG_STATE_HOME', state);
    onTestFinished(() => {
      vi.unstubAllEnvs();
      rmSync(state, { recursive: true, force: true });
    });
    const source = `${BASE_URL}?access_token=test-secret`;
    await addSkillToLock('alpha-skill', {
      source: 'skills.example.com',
      sourceType: 'well-known',
      sourceBaseUrl: source,
      sourceUrl: `${BASE_URL}/.well-known/skills/alpha-skill/SKILL.md`,
      skillFolderHash: '',
      wellKnownDigest: DIGEST_A,
    });
    stubWellKnownServer(null);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    const result = await updateGlobalSkills({ yes: true });

    expect(result.failCount).toBe(1);
    const output = log.mock.calls.map(([line]) => String(line ?? '')).join('\n');
    expect(output).toContain(`Failed to check skills from ${source}`);
    expect(output).not.toContain('All global skills are up to date');

    log.mockRestore();
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(console, 'log').mockImplementation((...args) => {
      process.stdout.write(format(...args) + '\n');
    });
    const exitCode = process.exitCode;
    try {
      for (const mode of ['check', 'update'] as const) {
        stderr.mockClear();
        stdout.mockClear();
        await runUpdate(['-g', '--json', '--yes'], mode);
        const progress = stderr.mock.calls.map(([chunk]) => String(chunk)).join('');
        expect(progress).not.toContain('test-secret');
        expect(progress).toContain(`Failed to check skills from ${BASE_URL}`);
        const json = stdout.mock.calls.map(([chunk]) => String(chunk)).join('');
        expect(JSON.parse(json)).toMatchObject([{ name: 'alpha-skill', status: 'failed' }]);
        expect(json).not.toContain('test-secret');
      }
    } finally {
      process.exitCode = exitCode;
    }
  });

  it('redacts credentials from JSON progress and collection change hints after installation', async () => {
    const home = mkdtempSync(join(tmpdir(), 'skills-wellknown-json-'));
    for (const [name, value] of Object.entries(createTestHomeEnvironment(home))) {
      vi.stubEnv(name, value);
    }
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    const source = `${BASE_URL}?access_token=test-secret`;
    stubWellKnownServer(v1Index(['alpha-skill']));
    const { installSkills } = await import('../src/index.ts');
    expect(
      (await installSkills(source, { scope: 'global', agents: ['universal'], telemetry: false }))
        .installed
    ).toHaveLength(1);
    const entry = await getSkillFromLock('alpha-skill');
    expect(entry?.sourceBaseUrl).toBe(source);

    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(console, 'log').mockImplementation((...args) => {
      process.stdout.write(format(...args) + '\n');
    });
    const exitCode = process.exitCode;
    try {
      for (const names of [['alpha-skill', 'beta-skill'], ['beta-skill']]) {
        stubWellKnownServer(v1Index(names));
        stderr.mockClear();
        stdout.mockClear();
        await runUpdate(['-g', '--json'], 'check');
        const progress = stderr.mock.calls.map(([chunk]) => String(chunk)).join('');
        expect(progress).not.toContain('test-secret');
        expect(progress).toContain(`npx skills add ${BASE_URL} --skill beta-skill`);
        if (!names.includes('alpha-skill')) {
          expect(progress).toContain('appear to have been deleted upstream');
        }
        expect(stdout.mock.calls.flat().join('')).not.toContain('test-secret');
      }
      const userinfoSource = BASE_URL.replace('://', '://mock-user:mock-password@');
      await addSkillToLock('alpha-skill', { ...entry!, sourceBaseUrl: userinfoSource });
      stderr.mockClear();
      stdout.mockClear();
      await runUpdate(['-g', '--json', '--yes'], 'update');
      const progress = stderr.mock.calls.map(([chunk]) => String(chunk)).join('');
      expect(progress).toContain(`npx skills add ${BASE_URL} --skill beta-skill`);
      expect(progress).toContain('appear to have been deleted upstream');
      expect(progress).not.toMatch(/mock-user|mock-password/);
      expect(stdout.mock.calls.flat().join('')).not.toMatch(/mock-user|mock-password/);
      expect((await getSkillFromLock('alpha-skill'))?.sourceBaseUrl).toBe(userinfoSource);

      const fetch = stubWellKnownServer(v1Index(['alpha-skill', 'beta-skill']), {
        ...V1_CONTENTS,
        'alpha-skill': skillMd('alpha-skill', '# Alpha v2'),
      });
      stderr.mockClear();
      stdout.mockClear();
      await runUpdate(['-g', '--json', '--yes'], 'update');
      expect(JSON.parse(stdout.mock.calls.map(([chunk]) => String(chunk)).join(''))).toMatchObject([
        { name: 'alpha-skill', status: 'updated' },
      ]);
      expect(stderr.mock.calls.flat().join('')).not.toMatch(/mock-user|mock-password/);
      expect(fetch.mock.calls.some(([url]) => String(url).includes('/alpha-skill/SKILL.md'))).toBe(
        true
      );
      const updated = await getSkillFromLock('alpha-skill');
      expect(updated?.sourceBaseUrl).toBe(userinfoSource);
      expect(updated?.wellKnownDigest).not.toBe(entry?.wellKnownDigest);
    } finally {
      process.exitCode = exitCode;
    }
  });

  it('reports deleted skills from a filtered well-known group', async () => {
    stubWellKnownServer(v2Index([{ name: 'beta-skill', digest: DIGEST_B }]), {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await processWellKnownUpdates(
      new Map([
        [
          BASE_URL,
          [
            { name: 'alpha-skill', digest: DIGEST_A },
            { name: 'beta-skill', digest: DIGEST_B },
          ],
        ],
      ]),
      false,
      { source: BASE_URL, yes: true, reportOutdated: () => {} }
    );

    const output = log.mock.calls.map(([line]) => line).join('\n');
    expect(output).toContain('appear to have been deleted upstream');
    expect(output).toContain('alpha-skill');
    expect(output).not.toContain('beta-skill');
  });
  it('prints diagnostic details when a well-known index exceeds the size limit', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('{}', {
            status: 200,
            headers: { 'content-length': String(2 * 1024 * 1024) },
          })
      )
    );
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    const result = await processWellKnownUpdates(
      new Map([[BASE_URL, [{ name: 'alpha-skill', digest: DIGEST_A }]]]),
      false,
      { reportOutdated: () => {} }
    );

    expect(result.failCount).toBe(1);
    const output = log.mock.calls.map(([line]) => String(line ?? '')).join('\n');
    expect(output).toContain(`Failed to check skills from ${BASE_URL}`);
    expect(output).toContain('SKILLS_WELLKNOWN_INDEX_TOO_LARGE');
    expect(output).toContain('wellKnown.maxIndexSize');
  });
});
