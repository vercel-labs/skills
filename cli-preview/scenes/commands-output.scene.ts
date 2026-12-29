import '../env.ts';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runConfig } from '../../src/commands/config.ts';
import { runFind } from '../../src/commands/find.ts';
import { runList } from '../../src/commands/list.ts';
import {
  printSkippedSkills,
  processWellKnownUpdates,
  updateProjectSkills,
} from '../../src/commands/update/update.ts';
import { diagnostics, formatError, warn } from '../../src/diagnostics.ts';
import { computeSkillFolderHash, writeLocalLock } from '../../src/lock/local.ts';
import { BOLD, DIM, pc, RESET } from '../../src/ui/color.ts';
import { errorOutro, p, withClackWarnings } from '../../src/ui/prompts.ts';
import {
  createCliTestEnvironment,
  createTestHomeEnvironment,
  runCli,
  runCliAsync,
} from '../../src/utils/test-utils.ts';
import { withWellKnownDemo } from '../../tests/fixtures/wellknown.ts';
import { captureCli, captureConsole, normalizeOutput, withIsolatedWorkspace } from '../harness.ts';
import type { PreviewScene } from '../types.ts';

function createSkill(dir: string, name: string, description: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`,
    'utf-8'
  );
}

function renderFindPrompt(...args: string[]): string {
  return execFileSync(process.execPath, [join(import.meta.dirname, 'find-prompt.ts'), ...args], {
    encoding: 'utf-8',
    env: { DISABLE_TELEMETRY: '1' },
  });
}

const narrowColumns = 60;

function previewWorkspaceInstall(scenario: 'dry-run' | 'missing') {
  return withIsolatedWorkspace(async ({ projectDir, homeDir }) => {
    const pack = join(projectDir, 'node_modules', 'demo-pack');
    createSkill(join(pack, 'skills', 'demo'), 'demo', 'Workspace skill');
    writeFileSync(join(pack, 'package.json'), '{"name":"demo-pack","version":"1.0.0"}');
    writeFileSync('package.json', '{"workspaces":["packages/*"]}');
    mkdirSync('packages/app', { recursive: true });
    writeFileSync('packages/app/package.json', '{"dependencies":{"demo-pack":"1.0.0"}}');

    const cli = (status: number, ...args: string[]) => {
      const result = spawnSync(
        process.execPath,
        [join(import.meta.dirname, '../../src/cli.ts'), ...args],
        {
          encoding: 'utf-8',
          env: { ...createTestHomeEnvironment(homeDir), FORCE_COLOR: '1', WT_SESSION: '1' },
        }
      );
      if (result.status !== status) throw result.error ?? new Error(result.stderr || result.stdout);
      return result.stdout;
    };
    cli(0, 'sync', '-r', '-y', '-a', 'codex');
    if (scenario === 'dry-run') return cli(0, 'install', '--dry-run');
    rmSync(pack, { recursive: true });
    return cli(1, 'install');
  });
}
function createCatalog(repo: string) {
  mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args],
      { cwd: repo, stdio: 'ignore' }
    );
  git('init', '-q');
  createSkill(join(repo, 'skills', 'alpha'), 'alpha', 'Existing skill');
  git('add', '.');
  git('commit', '-qm', 'alpha');
  return git;
}

function withMissingWellKnownSkill(
  render: (
    dir: string,
    cli: (...args: string[]) => ReturnType<typeof runCliAsync>
  ) => Promise<string>
) {
  return withIsolatedWorkspace(({ projectDir, homeDir }) =>
    withWellKnownDemo(async (url) => {
      const cli = (...args: string[]) => runCliAsync(args, projectDir, { HOME: homeDir });
      const added = await cli('add', url, '-s', 'demo', '-a', 'codex', '-y');
      if (added.exitCode !== 0) throw new Error(added.stderr);
      const dir = join(projectDir, '.agents', 'skills', 'demo');
      rmSync(dir, { recursive: true });
      return normalizeOutput(await render(dir, cli), [[url, 'https://skills.example.com']]);
    })
  );
}

export const commandOutputScenes: readonly PreviewScene[] = [
  {
    id: 'commands/check-well-known-json-redaction',
    group: 'commands',
    title: 'skills check --json (Well-known source)',
    description: 'Progress for a well-known source with a credential-bearing URL.',
    render: () =>
      withIsolatedWorkspace(async () => {
        const originalFetch = globalThis.fetch;
        globalThis.fetch = async () => new Response(null, { status: 404 });
        try {
          return await captureConsole(async () => {
            await processWellKnownUpdates(
              new Map([
                [
                  'https://mock-user:mock-password@skills.example.com/pack?token=test-token',
                  [{ name: 'example-skill', digest: 'sha256:example' }],
                ],
              ]),
              true,
              { json: true, reportOutdated: () => {} }
            );
          });
        } finally {
          globalThis.fetch = originalFetch;
        }
      }),
  },
  {
    id: 'commands/find-ninth-result',
    group: 'commands',
    title: 'skills find (Ninth Result)',
    description: 'Press Down eight times in ten search results to scroll the ninth into view.',
    render: () => renderFindPrompt(),
  },
  {
    id: 'commands/find-wrapped-results',
    group: 'commands',
    title: 'skills find (Wrapped Results)',
    description: 'Move down once when both results span two terminal rows.',
    columns: narrowColumns,
    wrap: true,
    render: () => renderFindPrompt(String(narrowColumns)),
  },
  {
    id: 'commands/find-query',
    group: 'commands',
    title: 'skills find <query>',
    description: 'Search results from the real CLI entry point, without the logo.',
    columns: 100,
    render: () => {
      const skills = [
        { id: 'acme/skills/e2e', source: 'acme/skills', name: 'e2e', installs: 1200 },
        { id: 'acme/skills/e2e-debug', source: 'acme/skills', name: 'e2e-debug', installs: 85 },
      ];
      const stub = `globalThis.fetch = async () => Response.json(${JSON.stringify({ skills })});`;
      return captureCli(['find', 'e2e'], {
        env: { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(stub)}` },
      });
    },
  },
  {
    id: 'commands/find-failed',
    group: 'commands',
    title: 'skills find (Search unavailable)',
    description: 'A failed search request must not look like an empty result.',
    columns: 100,
    render: () =>
      withIsolatedWorkspace(async () => {
        const originalFetch = globalThis.fetch;
        const exitCode = process.exitCode;
        globalThis.fetch = async () => new Response(null, { status: 503 });
        try {
          return await captureConsole(() => runFind(['testing']));
        } finally {
          globalThis.fetch = originalFetch;
          process.exitCode = exitCode;
        }
      }),
  },
  {
    id: 'commands/find-source-fallback',
    group: 'commands',
    title: 'skills find (Mixed sources)',
    description: 'GitHub, well-known URL, bare domain and missing source in one search.',
    columns: 100,
    render: () =>
      withIsolatedWorkspace(async () => {
        const originalFetch = globalThis.fetch;
        const originalApiUrl = process.env.SKILLS_API_URL;
        const originalTelemetry = process.env.DISABLE_TELEMETRY;
        process.env.SKILLS_API_URL = 'https://skills.sh';
        process.env.DISABLE_TELEMETRY = '1';
        globalThis.fetch = async () =>
          Response.json({
            skills: [
              { id: 'owner/repo/demo', source: 'owner/repo', name: 'demo', installs: 4 },
              { id: 'test', source: 'https://registry.example/catalog', name: 'test', installs: 2 },
              {
                id: 'vercel.com/deploy-to-vercel',
                source: 'vercel.com',
                name: 'deploy-to-vercel',
                installs: 1,
              },
              { id: 'acme/team-skills/testing', name: 'testing', installs: 1200 },
            ],
          });
        try {
          return await captureConsole(() => runFind(['test']));
        } finally {
          globalThis.fetch = originalFetch;
          if (originalApiUrl === undefined) delete process.env.SKILLS_API_URL;
          else process.env.SKILLS_API_URL = originalApiUrl;
          if (originalTelemetry === undefined) delete process.env.DISABLE_TELEMETRY;
          else process.env.DISABLE_TELEMETRY = originalTelemetry;
        }
      }),
  },
  {
    id: 'commands/add-well-known-internal',
    group: 'commands',
    title: 'skills add <url> -l --include-internal',
    description: 'List public and internal skills from a well-known index.',
    columns: 100,
    render: () =>
      withIsolatedWorkspace(async ({ projectDir, homeDir }) => {
        const fixture = new URL('../../tests/fixtures/well-known-internal.mjs', import.meta.url);
        const result = runCli(
          ['add', 'https://registry.example.com', '-l', '--include-internal'],
          projectDir,
          { HOME: homeDir, NODE_OPTIONS: `--import=${fixture.href}` }
        );
        if (result.exitCode !== 0) throw new Error(result.stderr);
        return result.stdout;
      }),
  },
  {
    id: 'commands/install-workspace',
    group: 'commands',
    title: 'skills install --dry-run (Workspace dependency)',
    description: 'Preview a locked skill provided by a hoisted workspace dependency after sync -r.',
    render: () => previewWorkspaceInstall('dry-run'),
  },
  {
    id: 'commands/install-workspace-missing',
    group: 'commands',
    title: 'skills install (Missing workspace dependency)',
    description: 'Retry guidance when a locked workspace dependency is missing from disk.',
    render: () => previewWorkspaceInstall('missing'),
  },
  {
    id: 'commands/check-well-known-missing',
    group: 'commands',
    title: 'skills check --json',
    description: 'A locked well-known skill is missing locally and unchanged upstream.',
    render: () =>
      withMissingWellKnownSkill(async (_, cli) => (await cli('check', '--json')).stdout),
  },
  {
    id: 'commands/check-well-known-mixed',
    group: 'commands',
    title: 'skills check -p',
    description: 'A Git skill is current and a well-known skill is missing in the same project.',
    render: () =>
      withMissingWellKnownSkill(async (_, cli) => {
        const repo = join(process.cwd(), 'catalog');
        createCatalog(repo);
        const url = pathToFileURL(repo).href;
        const added = await cli('add', url, '-a', 'codex', '-y');
        if (added.exitCode !== 0) throw new Error(added.stderr);
        const check = await cli('check', '-p');
        if (check.exitCode !== 1) throw new Error(check.stderr);
        return normalizeOutput(check.stdout, [[url, 'file:///demo/catalog']]);
      }),
  },
  {
    id: 'commands/update-well-known-conflict',
    group: 'commands',
    title: 'skills update -y --json',
    description: 'A missing well-known skill has local files left in its directory.',
    render: () =>
      withMissingWellKnownSkill(async (dir, cli) => {
        mkdirSync(dir);
        writeFileSync(join(dir, 'notes.txt'), 'Keep me');
        return (await cli('update', '-y', '--json')).stdout;
      }),
  },
  {
    id: 'commands/update-discover-json',
    group: 'commands',
    title: 'skills update --discover --json',
    description: 'JSON result of discovering a new skill from a tracked local Git source.',
    columns: 100,
    render: () =>
      withIsolatedWorkspace(async ({ rootDir, projectDir, homeDir }) => {
        const repo = join(rootDir, 'catalog');
        const url = pathToFileURL(repo).href;
        const git = createCatalog(repo);
        const env = { HOME: homeDir };
        const added = runCli(['add', url, '-a', 'codex', '-y'], projectDir, env);
        if (added.exitCode !== 0) throw new Error(added.stderr);

        createSkill(join(repo, 'skills', 'beta'), 'beta', 'New skill');
        git('add', '.');
        git('commit', '-qm', 'beta');
        const updated = runCli(['update', '-p', '-y', '--discover', '--json'], projectDir, env);
        if (updated.exitCode !== 0) throw new Error(updated.stderr);
        return normalizeOutput(updated.stdout, [[url, 'file:///demo/catalog']]);
      }),
  },
  {
    id: 'commands/list-populated',
    group: 'commands',
    title: 'skills list (Populated)',
    description:
      'Real `skills list` output with universal, symlinked, untracked, and missing locked skills.',
    columns: 100,
    render: () =>
      withIsolatedWorkspace(async ({ homeDir, projectDir }) => {
        mkdirSync(join(homeDir, '.codex'), { recursive: true });
        mkdirSync(join(homeDir, '.claude'), { recursive: true });

        const canonicalReact = join(projectDir, '.agents', 'skills', 'vercel-react-best-practices');
        const canonicalDesign = join(projectDir, '.agents', 'skills', 'web-design-guidelines');
        const canonicalLocal = join(projectDir, '.agents', 'skills', 'local-workflow');

        createSkill(
          canonicalReact,
          'vercel-react-best-practices',
          'React & Next.js best practices'
        );
        createSkill(canonicalDesign, 'web-design-guidelines', 'Web UI & accessibility guidelines');
        createSkill(canonicalLocal, 'local-workflow', 'Project-local untracked workflow');

        const claudeSkillsDir = join(projectDir, '.claude', 'skills');
        mkdirSync(claudeSkillsDir, { recursive: true });
        const symlinkTarget =
          process.platform === 'win32'
            ? canonicalDesign
            : '../../.agents/skills/web-design-guidelines';
        symlinkSync(
          symlinkTarget,
          join(claudeSkillsDir, 'web-design-guidelines'),
          process.platform === 'win32' ? 'junction' : 'dir'
        );

        const reactHash = await computeSkillFolderHash(canonicalReact);
        const designHash = await computeSkillFolderHash(canonicalDesign);

        await writeLocalLock(
          {
            version: 2,
            skills: {
              'vercel-react-best-practices': {
                source: 'vercel-labs/agent-skills',
                sourceType: 'github',
                computedHash: reactHash,
              },
              'web-design-guidelines': {
                source: 'vercel-labs/agent-skills',
                sourceType: 'github',
                computedHash: designHash,
              },
              'deleted-upstream-skill': {
                source: 'acme/team-skills',
                sourceType: 'github',
                computedHash: 'a'.repeat(64),
              },
            },
          },
          projectDir
        );

        const raw = await captureConsole(async () => {
          await runList([], undefined);
        });
        return normalizeOutput(raw, [
          [projectDir, '~/project'],
          [homeDir, '~'],
        ]);
      }),
  },
  {
    id: 'commands/list-many-agents',
    group: 'commands',
    title: 'skills list (Many Agents)',
    description:
      'Real `skills list` when skills are linked across 10+ universal and non-universal agents.',
    columns: 100,
    render: () =>
      withIsolatedWorkspace(async ({ homeDir, projectDir }) => {
        for (const homeDotDir of [
          '.codex',
          '.cursor',
          '.claude',
          '.gemini',
          '.copilot',
          '.windsurf',
          '.roo',
          '.trae',
          '.continue',
          '.kilocode',
        ]) {
          mkdirSync(join(homeDir, homeDotDir), { recursive: true });
        }

        const canonicalReact = join(projectDir, '.agents', 'skills', 'vercel-react-best-practices');
        const canonicalDesign = join(projectDir, '.agents', 'skills', 'web-design-guidelines');
        createSkill(canonicalReact, 'vercel-react-best-practices', 'React best practices');
        createSkill(canonicalDesign, 'web-design-guidelines', 'Web design guidelines');

        for (const agentDir of ['.claude', '.windsurf', '.roo', '.trae', '.continue']) {
          const dir = join(projectDir, agentDir, 'skills');
          mkdirSync(dir, { recursive: true });
          for (const [skillName, canonical] of [
            ['vercel-react-best-practices', canonicalReact],
            ['web-design-guidelines', canonicalDesign],
          ] as const) {
            const target =
              process.platform === 'win32' ? canonical : `../../.agents/skills/${skillName}`;
            symlinkSync(
              target,
              join(dir, skillName),
              process.platform === 'win32' ? 'junction' : 'dir'
            );
          }
        }

        const reactHash = await computeSkillFolderHash(canonicalReact);
        await writeLocalLock(
          {
            version: 2,
            skills: {
              'vercel-react-best-practices': {
                source: 'vercel-labs/agent-skills',
                sourceType: 'github',
                computedHash: reactHash,
              },
              'web-design-guidelines': {
                source: 'vercel-labs/agent-skills',
                sourceType: 'github',
                computedHash: 'b'.repeat(64),
              },
            },
          },
          projectDir
        );

        const raw = await captureConsole(async () => {
          await runList([], undefined);
        });
        return normalizeOutput(raw, [
          [projectDir, '~/project'],
          [homeDir, '~'],
        ]);
      }),
  },
  {
    id: 'commands/list-json',
    group: 'commands',
    title: 'skills list --json -a claude-code',
    description: 'JSON output for a project skill installed in Claude Code.',
    columns: 100,
    render: () =>
      withIsolatedWorkspace(async ({ homeDir, projectDir }) => {
        createSkill(join(projectDir, '.claude', 'skills', 'demo'), 'demo', 'Demo skill');
        const raw = await captureConsole(async () => {
          await runList(['--json', '-a', 'claude-code']);
        });
        const rows: { path: string }[] = JSON.parse(raw);
        for (const row of rows) {
          row.path = normalizeOutput(row.path, [
            [projectDir, '~/project'],
            [homeDir, '~'],
          ]);
        }
        return JSON.stringify(rows, null, 2) + '\n';
      }),
  },
  {
    id: 'commands/list-shared-agent-dir',
    group: 'commands',
    title: 'skills list (Shared Agent Directory)',
    description: 'List a project skill read by both detected Trae variants.',
    columns: 100,
    render: () =>
      withIsolatedWorkspace(async ({ homeDir, projectDir }) => {
        mkdirSync(join(homeDir, '.trae'), { recursive: true });
        mkdirSync(join(homeDir, '.trae-cn'), { recursive: true });
        createSkill(
          join(projectDir, '.trae', 'skills', 'shared-skill'),
          'shared-skill',
          'Shared skill'
        );
        const raw = await captureConsole(async () => {
          await runList(['-a', 'trae', 'trae-cn'], undefined);
        });
        return normalizeOutput(raw, [
          [projectDir, '~/project'],
          [homeDir, '~'],
        ]);
      }),
  },
  {
    id: 'commands/list-empty',
    group: 'commands',
    title: 'skills list (Empty)',
    description: 'Real `skills list` empty-state output when no project skills are installed.',
    columns: 100,
    render: () =>
      withIsolatedWorkspace(async ({ homeDir, projectDir }) => {
        const raw = await captureConsole(async () => {
          await runList([], undefined);
        });
        return normalizeOutput(raw, [
          [projectDir, '~/project'],
          [homeDir, '~'],
        ]);
      }),
  },
  {
    id: 'commands/update-skipped',
    group: 'commands',
    title: 'skills update (Skipped skills)',
    description: 'Reinstall commands for a copied, a linked, and a renamed skill from one source.',
    columns: 100,
    render: () =>
      captureConsole(() => {
        const skill = {
          reason: 'Local path',
          sourceUrl: '/work/team-skills',
          sourceType: 'local',
        };
        printSkippedSkills(
          [
            { ...skill, name: 'testing', installMode: 'copy' },
            { ...skill, name: 'review' },
            { ...skill, name: 'team-docs', skillName: 'docs' },
          ],
          true
        );
      }),
  },
  {
    id: 'commands/update-selected-skill-deletions',
    group: 'commands',
    title: 'skills update alpha -p (Deleted sibling filtered by name)',
    description:
      'Updating one selected skill does not warn about or prune an unselected sibling deleted upstream.',
    columns: 100,
    render: () =>
      withIsolatedWorkspace(async ({ rootDir, homeDir, projectDir }) => {
        const repo = join(rootDir, 'catalog');
        const url = pathToFileURL(repo).href;
        const git = createCatalog(repo);
        createSkill(join(repo, 'skills', 'beta'), 'beta', 'Sibling skill');
        git('add', '.');
        git('commit', '-qm', 'beta');
        const added = spawnSync(
          process.execPath,
          [
            join(import.meta.dirname, '../../src/cli.ts'),
            'add',
            url,
            '--skill',
            'alpha',
            'beta',
            '-a',
            'claude-code',
            '-y',
          ],
          { cwd: projectDir, encoding: 'utf-8', env: { ...process.env, DISABLE_TELEMETRY: '1' } }
        );
        if (added.status !== 0) throw new Error(added.stderr || added.stdout);
        writeFileSync(
          join(repo, 'skills', 'alpha', 'SKILL.md'),
          '---\nname: alpha\ndescription: Updated skill\n---\n\n# alpha\n'
        );
        rmSync(join(repo, 'skills', 'beta'), { recursive: true });
        git('add', '-A');
        git('commit', '-qm', 'update alpha and remove beta');
        const raw = await captureConsole(
          async () => {
            await updateProjectSkills({ skills: ['alpha'], yes: true });
          },
          { columns: 100 }
        );
        return normalizeOutput(raw, [
          [url, 'file:///demo/catalog'],
          [projectDir, '~/project'],
          [homeDir, '~'],
          [rootDir, '~/workspace'],
        ]);
      }),
  },
  {
    id: 'commands/update-project-local-path',
    group: 'commands',
    title: 'skills update (Project skill from a local path)',
    description: 'A project skill installed from a folder is listed with its reinstall command.',
    columns: 100,
    render: () =>
      withIsolatedWorkspace(async ({ projectDir }) => {
        writeFileSync(
          join(projectDir, 'skills-lock.json'),
          JSON.stringify({
            version: 2,
            skills: {
              review: { source: '/work/team-skills', sourceType: 'local', computedHash: 'abc' },
            },
          })
        );
        return captureConsole(async () => {
          await updateProjectSkills();
        });
      }),
  },
  {
    id: 'commands/remove-not-found',
    group: 'commands',
    title: 'skills remove (Name not installed)',
    description: 'Remove one installed skill and report a misspelled one.',
    columns: 100,
    render: () =>
      withIsolatedWorkspace(async ({ homeDir, projectDir }) => {
        for (const name of ['testing', 'code-review']) {
          createSkill(join(projectDir, '.agents', 'skills', name), name, 'Demo skill');
        }
        const cli = join(import.meta.dirname, '..', '..', 'src', 'cli.ts');
        // Exits with 1, and `runCli` strips colors.
        return spawnSync(process.execPath, [cli, 'remove', 'testing', 'code-reveiw', '-y'], {
          cwd: projectDir,
          encoding: 'utf-8',
          env: createCliTestEnvironment({
            ...createTestHomeEnvironment(homeDir),
            FORCE_COLOR: '1',
            TERM: 'xterm-256color',
            WT_SESSION: '1',
          }),
        }).stdout;
      }),
  },
  {
    id: 'commands/config-init-yml',
    group: 'commands',
    title: 'skills config init (Existing .yml)',
    description: 'Initialize a project that already has skills.config.yml.',
    columns: 100,
    render: () =>
      withIsolatedWorkspace(async ({ projectDir }) => {
        writeFileSync(join(projectDir, 'skills.config.yml'), 'mode: copy\n');
        const raw = await captureConsole(async () => {
          try {
            await runConfig(['init'], projectDir);
          } catch (error) {
            if (!diagnostics.SKILLS_CONFIG_FILE_EXISTS.is(error)) throw error;
            console.error(`Error: ${formatError(error)}`);
          }
        });
        return normalizeOutput(raw, [[projectDir, '~/project']]);
      }),
  },
  {
    id: 'commands/config-list',
    group: 'commands',
    title: 'skills config list',
    description:
      'Real `skills config list` output merging global, local, and default layers with origin badges.',
    columns: 100,
    render: () =>
      withIsolatedWorkspace(async ({ homeDir, projectDir }) => {
        const globalConfigDir = join(homeDir, '.config', 'skills');
        mkdirSync(globalConfigDir, { recursive: true });
        writeFileSync(
          join(globalConfigDir, 'config.yaml'),
          [
            'scope: project',
            'telemetry: false',
            'audit:',
            '  enabled: true',
            '  exclude:',
            '    - acme/internal-skills',
            '',
          ].join('\n'),
          'utf-8'
        );

        writeFileSync(
          join(projectDir, 'skills.config.yaml'),
          [
            'mode: symlink',
            'gitignore: auto',
            'agents:',
            '  default:',
            '    - claude-code',
            '    - codex',
            '',
          ].join('\n'),
          'utf-8'
        );

        const raw = await captureConsole(async () => {
          await runConfig(['list'], projectDir);
        });
        return normalizeOutput(raw, [
          [projectDir, '~/project'],
          [homeDir, '~'],
        ]);
      }),
  },
  {
    id: 'commands/config-validate-syntax-error',
    group: 'commands',
    title: 'skills config validate (YAML Syntax Error)',
    description: 'Point to the line and column of a YAML syntax error in a config file.',
    columns: 100,
    render: () =>
      withIsolatedWorkspace(async ({ projectDir }) => {
        writeFileSync(
          join(projectDir, 'skills.config.yaml'),
          'mode: copy\nlockfile: true\nmode: symlink\n'
        );
        const raw = await captureConsole(() => runConfig(['validate', '--local'], projectDir));
        return normalizeOutput(raw, [[projectDir, '~/project']]);
      }),
  },
  {
    id: 'commands/diagnostics-gallery',
    group: 'commands',
    title: 'Diagnostics Gallery',
    description:
      'Representative `diagnostics.SKILLS_*` errors and warnings rendered through `formatError()`.',
    columns: 100,
    render: () =>
      captureConsole(() => {
        const samples = [
          diagnostics.SKILLS_GIT_AUTH_FAILED({
            url: 'https://github.com/acme/private-skills.git',
            sshUrl: 'git@github.com:acme/private-skills.git',
            host: 'github.com',
          }),
          diagnostics.SKILLS_UNKNOWN_OPTION({ option: '--dryrun' }),
          diagnostics.SKILLS_CATEGORY_DIR_CONFLICT({
            path: '.claude/skills/frontend',
            skills: ['react-perf', 'tailwind-audit'],
          }),
          diagnostics.SKILLS_AUDIT_FLAGGED({
            skill: 'untrusted-shell-macro',
            flagged: ['Gen: high risk', 'Socket: 3 alerts', 'Snyk: high risk'],
            url: 'https://skills.sh/acme/agent-skills/untrusted-shell-macro',
          }),
          diagnostics.SKILLS_AUDIT_BLOCKED({
            skills: ['untrusted-shell-macro'],
            url: 'https://skills.sh/acme/agent-skills/untrusted-shell-macro',
          }),
          diagnostics.SKILLS_INVALID_PACKAGE_JSON({
            path: 'node_modules/@acme/skills-pack/package.json',
            reason: 'Expected property name or "}" in JSON at position 42',
          }),
        ];

        console.log(
          `${BOLD}Diagnostics Catalog Preview${RESET} ${DIM}(src/diagnostics.ts)${RESET}`
        );
        console.log();
        samples.forEach((diag, index) => {
          if (index > 0) console.log();
          console.log(formatError(diag));
        });
      }),
  },
  {
    id: 'commands/diagnostics-clack-flow',
    group: 'commands',
    title: 'Diagnostics in Clack Flow',
    description:
      'Real `withClackWarnings`, `p.log.error`, and multiline `errorOutro` keeping `╰▶ fix:` lines aligned inside Clack’s `│` gutter.',
    columns: 100,
    render: () =>
      captureConsole(() => {
        p.intro(pc.bgCyan(pc.black(' skills ')));
        p.log.step('Source: vercel-labs/agent-skills');
        withClackWarnings(() => {
          warn(
            diagnostics.SKILLS_CATEGORY_DIR_CONFLICT({
              path: '.claude/skills/frontend',
              skills: ['react-perf', 'tailwind-audit'],
            })
          );
          warn(
            diagnostics.SKILLS_DOWNLOAD_NOT_LOCKED({
              url: 'https://downloads.example.com/skills/alpha.md',
              skills: ['alpha'],
            })
          );
        });
        p.log.error(
          formatError(
            diagnostics.SKILLS_GIT_AUTH_FAILED({
              url: 'https://github.com/acme/private-skills.git',
              sshUrl: 'git@github.com:acme/private-skills.git',
              host: 'github.com',
            })
          )
        );
        errorOutro(
          pc.red(
            formatError(
              diagnostics.SKILLS_INVALID_AGENTS({
                invalid: ['claud'],
                valid: ['claude-code', 'codex', 'cursor'],
              })
            )
          )
        );
      }),
  },
];
