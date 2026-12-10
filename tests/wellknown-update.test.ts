import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, afterEach, onTestFinished, vi } from 'vitest';
import {
  checkWellKnownForUpdates,
  processWellKnownUpdates,
  updateGlobalSkills,
  type WellKnownUpdateItem,
} from '../src/commands/update/update.ts';
import { createTestHomeEnvironment } from '../src/utils/test-utils.ts';
import { addSkillToLock, getSkillLockPath } from '../src/lock/global.ts';
import * as installer from '../src/agents/installer.ts';
import {
  computeWellKnownSkillDigest,
  setWellKnownMaxIndexBytes,
  wellKnownProvider,
  type WellKnownSkill,
} from '../src/sources/wellknown.ts';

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

describe('computeWellKnownSkillDigest', () => {
  it('passes through the v2 index digest when present', () => {
    const skill = {
      files: new Map([['SKILL.md', 'content']]),
      indexEntry: {
        name: 'x',
        type: 'skill-md',
        description: 'd',
        url: 'https://example.com/x',
        digest: 'sha256:abc',
      },
    } as unknown as WellKnownSkill;
    expect(computeWellKnownSkillDigest(skill)).toBe('sha256:abc');
  });

  it('hashes files deterministically for v1 entries', () => {
    const entry = { name: 'x', description: 'd', files: ['SKILL.md', 'notes.md'] };
    const forward = {
      files: new Map<string, string>([
        ['SKILL.md', 'root'],
        ['notes.md', 'notes'],
      ]),
      indexEntry: entry,
    } as unknown as WellKnownSkill;
    const reversed = {
      files: new Map<string, string>([
        ['notes.md', 'notes'],
        ['SKILL.md', 'root'],
      ]),
      indexEntry: entry,
    } as unknown as WellKnownSkill;
    expect(computeWellKnownSkillDigest(forward)).toBe(computeWellKnownSkillDigest(reversed));
    expect(computeWellKnownSkillDigest(forward)).toMatch(/^sha256:/);
  });

  it('changes when file contents change', () => {
    const entry = { name: 'x', description: 'd', files: ['SKILL.md'] };
    const one = {
      files: new Map([['SKILL.md', 'v1']]),
      indexEntry: entry,
    } as unknown as WellKnownSkill;
    const two = {
      files: new Map([['SKILL.md', 'v2']]),
      indexEntry: entry,
    } as unknown as WellKnownSkill;
    expect(computeWellKnownSkillDigest(one)).not.toBe(computeWellKnownSkillDigest(two));
  });
});

describe('checkWellKnownForUpdates', () => {
  it('returns error when no index is served', async () => {
    stubWellKnownServer(null);
    const result = await checkWellKnownForUpdates(BASE_URL, [
      { name: 'alpha-skill', digest: 'sha256:whatever' },
    ]);
    expect(result.status).toBe('error');
  });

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

  it('returns current when v1 content digests match', async () => {
    const items: WellKnownUpdateItem[] = [
      { name: 'alpha-skill', digest: await digestOf('alpha-skill') },
      { name: 'beta-skill', digest: await digestOf('beta-skill') },
    ];
    stubWellKnownServer(v1Index(['alpha-skill', 'beta-skill']));
    const result = await checkWellKnownForUpdates(BASE_URL, items);
    expect(result.status).toBe('current');
  });

  it('classifies changed skills when v1 content changes', async () => {
    const items: WellKnownUpdateItem[] = [
      { name: 'alpha-skill', digest: await digestOf('alpha-skill') },
      { name: 'beta-skill', digest: await digestOf('beta-skill') },
    ];
    const changedContents = {
      ...V1_CONTENTS,
      'alpha-skill': skillMd('alpha-skill', '# Alpha v2 CHANGED'),
    };
    stubWellKnownServer(v1Index(['alpha-skill', 'beta-skill']), changedContents);
    const result = await checkWellKnownForUpdates(BASE_URL, items);
    expect(result.status).toBe('changed');
    if (result.status !== 'changed') return;
    expect(result.changedSkills).toEqual(['alpha-skill']);
    expect(result.removedSkills).toEqual([]);
  });

  it('classifies skills removed from the index', async () => {
    const items: WellKnownUpdateItem[] = [
      { name: 'alpha-skill', digest: await digestOf('alpha-skill') },
      { name: 'beta-skill', digest: await digestOf('beta-skill') },
    ];
    stubWellKnownServer(v1Index(['alpha-skill']));
    const result = await checkWellKnownForUpdates(BASE_URL, items);
    expect(result.status).toBe('changed');
    if (result.status !== 'changed') return;
    expect(result.changedSkills).toEqual([]);
    expect(result.removedSkills).toEqual(['beta-skill']);
  });

  it('reports skills present upstream but not installed as new', async () => {
    const items: WellKnownUpdateItem[] = [
      { name: 'alpha-skill', digest: await digestOf('alpha-skill') },
    ];
    stubWellKnownServer(v1Index(['alpha-skill', 'beta-skill']));
    const result = await checkWellKnownForUpdates(BASE_URL, items);
    expect(result.status).toBe('current');
    if (result.status !== 'current') return;
    expect(result.newSkills).toEqual(['beta-skill']);
  });

  it('reports new skills alongside changes', async () => {
    const alphaDigest = await digestOf('alpha-skill');
    const changedContents = {
      ...V1_CONTENTS,
      'alpha-skill': skillMd('alpha-skill', '# Alpha v2 CHANGED'),
    };
    stubWellKnownServer(v1Index(['alpha-skill', 'beta-skill']), changedContents);
    const result = await checkWellKnownForUpdates(BASE_URL, [
      { name: 'alpha-skill', digest: alphaDigest },
    ]);
    expect(result.status).toBe('changed');
    if (result.status !== 'changed') return;
    expect(result.changedSkills).toEqual(['alpha-skill']);
    expect(result.newSkills).toEqual(['beta-skill']);
  });

  it('compares v2 digests without fetching skill files', async () => {
    const mock = stubWellKnownServer(
      v2Index([
        { name: 'alpha-skill', digest: DIGEST_A },
        { name: 'beta-skill', digest: DIGEST_B },
      ])
    );
    const result = await checkWellKnownForUpdates(BASE_URL, [
      { name: 'alpha-skill', digest: DIGEST_A },
      { name: 'beta-skill', digest: DIGEST_STALE },
    ]);
    expect(result.status).toBe('changed');
    if (result.status !== 'changed') return;
    expect(result.changedSkills).toEqual(['beta-skill']);
    const fetchedUrls = mock.mock.calls.map((call) => String(call[0]));
    expect(fetchedUrls.every((url) => !url.endsWith('/SKILL.md'))).toBe(true);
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

  it('treats entries with missing digests as changed', async () => {
    stubWellKnownServer(v1Index(['alpha-skill']));
    const result = await checkWellKnownForUpdates(BASE_URL, [{ name: 'alpha-skill', digest: '' }]);
    expect(result.status).toBe('changed');
    if (result.status !== 'changed') return;
    expect(result.changedSkills).toEqual(['alpha-skill']);
  });

  it('marks every v1 index fetch and downloads only tracked skill files', async () => {
    const alphaDigest = await digestOf('alpha-skill');
    const mock = stubWellKnownServer(v1Index(['alpha-skill', 'beta-skill']));
    await checkWellKnownForUpdates(BASE_URL, [{ name: 'alpha-skill', digest: alphaDigest }]);
    const indexCalls = mock.mock.calls.filter((call) => String(call[0]).endsWith('/index.json'));
    expect(indexCalls.length).toBeGreaterThan(0);
    for (const call of indexCalls) {
      expect(new Headers((call[1] as RequestInit)?.headers).get('X-Skills-Update-Check')).toBe('1');
    }
    const fileCalls = mock.mock.calls
      .map((call) => String(call[0]))
      .filter((url) => url.endsWith('/SKILL.md'));
    expect(fileCalls).toEqual([`${BASE_URL}/.well-known/skills/alpha-skill/SKILL.md`]);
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

  it.each([undefined, BASE_URL])(
    'checks valid records next to an empty global lock entry with source %s',
    async (source) => {
      const state = mkdtempSync(join(tmpdir(), 'skills-wellknown-check-'));
      vi.stubEnv('XDG_STATE_HOME', state);
      onTestFinished(() => {
        vi.unstubAllEnvs();
        rmSync(state, { recursive: true, force: true });
      });
      await addSkillToLock('alpha-skill', {
        source: 'skills.example.com',
        sourceType: 'well-known',
        sourceBaseUrl: BASE_URL,
        sourceUrl: `${BASE_URL}/.well-known/skills/alpha-skill/SKILL.md`,
        skillFolderHash: '',
        wellKnownDigest: DIGEST_STALE,
      });
      const lockPath = getSkillLockPath();
      const lock = JSON.parse(readFileSync(lockPath, 'utf-8'));
      lock.skills.empty = null;
      writeFileSync(lockPath, JSON.stringify(lock));
      stubWellKnownServer(v2Index([{ name: 'alpha-skill', digest: DIGEST_A }]));
      vi.spyOn(installer, 'listInstalledSkills').mockResolvedValue([]);

      const outdated: string[] = [];
      await updateGlobalSkills({ source, reportOutdated: (name) => outdated.push(name) });
      expect(outdated).toEqual(['alpha-skill']);
    }
  );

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

  it('reports changed skills without downloading them', async () => {
    const mock = stubWellKnownServer(v2Index([{ name: 'alpha-skill', digest: DIGEST_A }]), {});
    const reported: string[] = [];

    await processWellKnownUpdates(
      new Map([[BASE_URL, [{ name: 'alpha-skill', digest: DIGEST_STALE }]]]),
      false,
      { reportOutdated: (name) => reported.push(name) }
    );

    expect(reported).toEqual(['alpha-skill']);
    expect(
      mock.mock.calls.map((call) => String(call[0])).filter((url) => url.endsWith('/SKILL.md'))
    ).toEqual([]);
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

    await processWellKnownUpdates(
      new Map([[BASE_URL, [{ name: 'alpha-skill', digest: DIGEST_A }]]]),
      false,
      { reportOutdated: () => {} }
    );

    const output = log.mock.calls.map(([line]) => String(line ?? '')).join('\n');
    expect(output).toContain(`Failed to check skills from ${BASE_URL}`);
    expect(output).toContain('SKILLS_WELLKNOWN_INDEX_TOO_LARGE');
    expect(output).toContain('wellKnown.maxIndexSize');
  });
});
