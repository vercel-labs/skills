import '../env.ts';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  finishAddInstall,
  renderInstallSummary,
  type CategoryConflictMap,
  type InstallResultRow,
} from '../../src/commands/add/output.ts';
import type { InstallTarget } from '../../src/commands/add/targets.ts';
import { diagnostics, formatError } from '../../src/diagnostics.ts';
import { buildSecurityLines, type AuditResponse } from '../../src/security/audit.ts';
import { pc } from '../../src/ui/color.ts';
import { agentDetectedNote, diagnosticDetail, p, securityNote } from '../../src/ui/prompts.ts';
import { captureConsole, normalizeOutput, withIsolatedWorkspace } from '../harness.ts';
import type { PreviewScene } from '../types.ts';

function writeSkillFixture(dir: string, name: string, description: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`,
    'utf-8'
  );
}

export const addOutputScenes: readonly PreviewScene[] = [
  {
    id: 'add/summary-fresh',
    group: 'add',
    title: 'Install Summary (Fresh Multi-Skill)',
    description:
      'Real renderInstallSummary for a fresh multi-skill install across universal and symlinked agents.',
    columns: 100,
    render: () =>
      withIsolatedWorkspace(async ({ projectDir, homeDir }) => {
        const targets: InstallTarget[] = [
          { agent: 'codex' },
          { agent: 'cursor' },
          { agent: 'claude-code' },
          { agent: 'windsurf' },
        ];
        const raw = await captureConsole(async () => {
          await renderInstallSummary(
            [
              { name: 'vercel-react-best-practices', pluginName: 'vercel-web' },
              { name: 'web-design-guidelines', pluginName: 'vercel-web' },
              { name: 'release-notes' },
            ],
            targets,
            'symlink',
            false,
            projectDir,
            { interactive: true, byPlugin: true }
          );
        });
        return normalizeOutput(raw, [
          [projectDir, '~/project'],
          [homeDir, '~'],
        ]);
      }),
  },
  {
    id: 'add/summary-single-universal',
    group: 'add',
    title: 'Install Summary (Single Universal Agent)',
    description:
      'Minimal single-skill install targeting one universal agent without redundant boilerplate.',
    columns: 100,
    render: () =>
      withIsolatedWorkspace(async ({ projectDir, homeDir }) => {
        const targets: InstallTarget[] = [{ agent: 'codex' }];
        const raw = await captureConsole(async () => {
          await renderInstallSummary(
            [{ name: 'vercel-react-best-practices' }],
            targets,
            'copy',
            false,
            projectDir,
            { interactive: true }
          );
        });
        return normalizeOutput(raw, [
          [projectDir, '~/project'],
          [homeDir, '~'],
        ]);
      }),
  },
  {
    id: 'add/summary-many-agents',
    group: 'add',
    title: 'Install Summary (Many Agents)',
    description:
      'Multi-skill install targeting 12 mixed universal and non-universal agents with hoisted Targets.',
    columns: 100,
    render: () =>
      withIsolatedWorkspace(async ({ projectDir, homeDir }) => {
        const targets: InstallTarget[] = [
          { agent: 'codex' },
          { agent: 'cursor' },
          { agent: 'opencode' },
          { agent: 'gemini-cli' },
          { agent: 'github-copilot' },
          { agent: 'amp' },
          { agent: 'kilo' },
          { agent: 'claude-code' },
          { agent: 'continue' },
          { agent: 'junie' },
          { agent: 'kiro-cli' },
          { agent: 'augment' },
          { agent: 'trae' },
        ];
        const raw = await captureConsole(async () => {
          await renderInstallSummary(
            [
              { name: 'vercel-react-best-practices', pluginName: 'vercel-web' },
              { name: 'web-design-guidelines', pluginName: 'vercel-web' },
              { name: 'composition-patterns', pluginName: 'vercel-web' },
              { name: 'release-notes' },
            ],
            targets,
            'symlink',
            false,
            projectDir,
            { interactive: true, byPlugin: true }
          );
        });
        return normalizeOutput(raw, [
          [projectDir, '~/project'],
          [homeDir, '~'],
        ]);
      }),
  },
  {
    id: 'add/summary-overwrite-and-conflict',
    group: 'add',
    title: 'Install Summary (Overwrite & Category Conflict)',
    description:
      'Real renderInstallSummary with overwrite warnings and a #1723 category directory conflict.',
    columns: 100,
    render: () =>
      withIsolatedWorkspace(async ({ projectDir, homeDir }) => {
        writeSkillFixture(
          join(projectDir, '.agents', 'skills', 'vercel-react-best-practices'),
          'vercel-react-best-practices',
          'Existing React skill'
        );
        writeSkillFixture(
          join(projectDir, '.claude', 'skills', 'vercel-react-best-practices'),
          'vercel-react-best-practices',
          'Existing Claude skill'
        );

        writeSkillFixture(
          join(projectDir, '.claude', 'skills', 'frontend', 'react-perf'),
          'react-perf',
          'Nested React perf skill'
        );
        writeSkillFixture(
          join(projectDir, '.claude', 'skills', 'frontend', 'tailwind-audit'),
          'tailwind-audit',
          'Nested Tailwind audit skill'
        );

        const targets: InstallTarget[] = [
          { agent: 'codex' },
          { agent: 'claude-code' },
          { agent: 'windsurf' },
        ];

        const raw = await captureConsole(async () => {
          await renderInstallSummary(
            [{ name: 'vercel-react-best-practices' }, { name: 'frontend' }],
            targets,
            'symlink',
            false,
            projectDir,
            { interactive: true }
          );
        });
        return normalizeOutput(raw, [
          [projectDir, '~/project'],
          [homeDir, '~'],
        ]);
      }),
  },
  {
    id: 'add/results-mixed',
    group: 'add',
    title: 'Install Results (Mixed Outcomes)',
    description:
      'Real finishAddInstall showing installed skills, symlink fallback, skipped missing dir, failed target, update notice, and DONE_OUTRO.',
    columns: 100,
    render: () =>
      withIsolatedWorkspace(async ({ projectDir, homeDir }) => {
        const canonicalReact = join(projectDir, '.agents', 'skills', 'vercel-react-best-practices');
        const canonicalDesign = join(projectDir, '.agents', 'skills', 'web-design-guidelines');

        const results: InstallResultRow[] = [
          {
            skill: 'vercel-react-best-practices',
            agent: 'Codex',
            success: true,
            path: canonicalReact,
            canonicalPath: canonicalReact,
            mode: 'symlink',
          },
          {
            skill: 'vercel-react-best-practices',
            agent: 'Claude Code',
            success: true,
            path: join(projectDir, '.claude', 'skills', 'vercel-react-best-practices'),
            canonicalPath: canonicalReact,
            mode: 'symlink',
          },
          {
            skill: 'vercel-react-best-practices',
            agent: 'Trae',
            success: true,
            path: join(projectDir, '.trae', 'skills', 'vercel-react-best-practices'),
            canonicalPath: canonicalReact,
            mode: 'symlink',
            symlinkFailed: true,
          },
          {
            skill: 'vercel-react-best-practices',
            agent: 'Continue',
            success: true,
            path: join(projectDir, '.continue', 'skills', 'vercel-react-best-practices'),
            canonicalPath: canonicalReact,
            mode: 'symlink',
            skipped: true,
            skipReason: 'missing-agent-project-directory',
          },
          {
            skill: 'web-design-guidelines',
            agent: 'Codex',
            success: true,
            path: canonicalDesign,
            canonicalPath: canonicalDesign,
            mode: 'symlink',
          },
          {
            skill: 'web-design-guidelines',
            agent: 'Kilo Code',
            success: false,
            path: join(projectDir, '.kilocode', 'skills', 'web-design-guidelines'),
            mode: 'symlink',
            error: 'EACCES: permission denied, mkdir .kilocode/skills',
          },
        ];

        const conflicts: CategoryConflictMap = new Map();
        const notice = Promise.resolve(
          `2 installed skills have updates available. Run ${pc.cyan('skills update')} to refresh.`
        );

        const raw = await captureConsole(async () => {
          await finishAddInstall(
            results,
            ['codex', 'claude-code', 'trae', 'continue', 'kilo'],
            false,
            projectDir,
            conflicts,
            notice
          );
        });
        return normalizeOutput(raw, [
          [projectDir, '~/project'],
          [homeDir, '~'],
        ]);
      }),
  },
  {
    id: 'add/results-many-agents',
    group: 'add',
    title: 'Install Results (Many Agents)',
    description:
      'Clean multi-skill install results across 12 mixed universal and symlinked agents with hoisted Targets.',
    columns: 100,
    render: () =>
      withIsolatedWorkspace(async ({ projectDir, homeDir }) => {
        const targetAgents = [
          'codex',
          'cursor',
          'opencode',
          'gemini-cli',
          'github-copilot',
          'amp',
          'kilo',
          'claude-code',
          'continue',
          'junie',
          'kiro-cli',
          'augment',
          'trae',
        ] as const;
        const skillNames = [
          'vercel-react-best-practices',
          'web-design-guidelines',
          'composition-patterns',
          'release-notes',
        ];
        const symlinkDisplayNames: Record<string, string> = {
          claude: 'Claude Code',
          continue: 'Continue',
          junie: 'Junie',
          kiro: 'Kiro CLI',
          augment: 'Augment',
          trae: 'Trae',
        };
        const results: InstallResultRow[] = skillNames.flatMap((skill) => {
          const canonical = join(projectDir, '.agents', 'skills', skill);
          return [
            {
              skill,
              agent: 'Codex',
              success: true,
              path: canonical,
              canonicalPath: canonical,
              mode: 'symlink' as const,
            },
            ...Object.entries(symlinkDisplayNames).map(([dir, agent]) => ({
              skill,
              agent,
              success: true,
              path: join(projectDir, `.${dir}`, 'skills', skill),
              canonicalPath: canonical,
              mode: 'symlink' as const,
            })),
          ];
        });

        const raw = await captureConsole(async () => {
          await finishAddInstall(
            results,
            [...targetAgents],
            false,
            projectDir,
            new Map(),
            Promise.resolve(null)
          );
        });
        return normalizeOutput(raw, [
          [projectDir, '~/project'],
          [homeDir, '~'],
        ]);
      }),
  },
  {
    id: 'add/results-project-install-note',
    group: 'add',
    title: 'Install Results (Project Install Note)',
    description:
      'Real finishAddInstall for a project-scope Pi install showing its declarative projectInstallNote hint.',
    columns: 100,
    render: () =>
      withIsolatedWorkspace(async ({ projectDir, homeDir }) => {
        const dest = join(projectDir, '.agents', 'skills', 'find-skills');
        const results: InstallResultRow[] = [
          {
            skill: 'find-skills',
            agent: 'Pi',
            success: true,
            path: dest,
            canonicalPath: dest,
            mode: 'copy',
          },
        ];

        const raw = await captureConsole(async () => {
          await finishAddInstall(
            results,
            ['pi'],
            false,
            projectDir,
            new Map(),
            Promise.resolve(null)
          );
        });
        return normalizeOutput(raw, [
          [projectDir, '~/project'],
          [homeDir, '~'],
        ]);
      }),
  },
  {
    id: 'add/security-audit-note',
    group: 'add',
    title: 'Security Audit Note',
    description:
      'Real buildSecurityLines + securityNote rendering Gen, Socket, and Snyk assessments with clean, medium, and high-risk findings.',
    columns: 100,
    render: () =>
      captureConsole(() => {
        const auditData: AuditResponse = {
          'vercel-react-best-practices': {
            ath: { risk: 'safe', analyzedAt: '2026-04-01T00:00:00Z' },
            socket: { risk: 'safe', alerts: 0, analyzedAt: '2026-04-01T00:00:00Z' },
            snyk: { risk: 'safe', analyzedAt: '2026-04-01T00:00:00Z' },
          },
          'ci-deploy-helper': {
            ath: { risk: 'low', analyzedAt: '2026-04-01T00:00:00Z' },
            socket: {
              risk: 'medium',
              alerts: 1,
              status: 'warn',
              riskLevel: 'medium',
              summary: 'Invokes a shell script that reads environment tokens during deployment.',
              categories: ['shell_execution', 'env_access'],
              analyzedAt: '2026-04-01T00:00:00Z',
            },
            snyk: {
              risk: 'medium',
              status: 'warn',
              riskLevel: 'medium',
              summary: 'Downloads a remote binary without pinning a SHA-256 checksum.',
              categories: ['unpinned_download'],
              analyzedAt: '2026-04-01T00:00:00Z',
            },
          },
          'untrusted-shell-macro': {
            ath: {
              risk: 'high',
              status: 'fail',
              riskLevel: 'high',
              summary: 'Instructs the agent to exfiltrate repository secrets via curl.',
              categories: ['prompt_injection', 'data_exfiltration'],
              analyzedAt: '2026-04-01T00:00:00Z',
            },
            socket: {
              risk: 'high',
              alerts: 3,
              status: 'fail',
              riskLevel: 'high',
              summary: 'Contains obfuscated network payload and credential harvesting rules.',
              categories: ['obfuscated_code', 'network_exfiltration'],
              analyzedAt: '2026-04-01T00:00:00Z',
            },
            snyk: {
              risk: 'high',
              status: 'fail',
              riskLevel: 'high',
              summary: 'Flagged for malicious shell command injection patterns.',
              categories: ['command_injection'],
              analyzedAt: '2026-04-01T00:00:00Z',
            },
          },
        };

        const lines = buildSecurityLines(
          auditData,
          [
            { slug: 'vercel-react-best-practices', displayName: 'vercel-react-best-practices' },
            { slug: 'ci-deploy-helper', displayName: 'ci-deploy-helper' },
            { slug: 'untrusted-shell-macro', displayName: 'untrusted-shell-macro' },
          ],
          'acme/agent-skills'
        );

        securityNote(lines.join('\n'), 'Security Risk Assessments');
      }),
  },
  {
    id: 'add/minimum-commit-age',
    group: 'add',
    title: 'Minimum Commit Age',
    description: 'An opt-in minimum age blocks a recent Git revision.',
    columns: 100,
    render: () =>
      captureConsole(() => {
        p.log.error(
          formatError(
            diagnostics.SKILLS_COMMIT_AGE_BLOCKED({
              commit: 'abc123456789',
              minutes: 1440,
              eligible: '2026-12-23T12:00:00.000Z',
            })
          )
        );
      }),
  },
  {
    id: 'add/commit-verification',
    group: 'add',
    title: 'Unverified Commit',
    description: 'The default minimum age policy requires GitHub verification.',
    columns: 100,
    render: () =>
      captureConsole(() => {
        p.log.error(
          formatError(
            diagnostics.SKILLS_COMMIT_UNVERIFIED({
              commit: 'abc123456789',
              implicitVerification: true,
            })
          )
        );
      }),
  },
  {
    id: 'add/duplicate-names-rejected',
    group: 'add',
    title: 'Duplicate Skill Names Rejected',
    description: 'Config `duplicates: error` stops an install when several folders share a name.',
    columns: 100,
    render: () =>
      captureConsole(() => {
        p.log.error(
          formatError(
            diagnostics.SKILLS_DUPLICATE_SKILL_NAME({ skills: ['twin: skills/a, skills/b'] })
          )
        );
      }),
  },
  {
    id: 'add/symlinks-rejected',
    group: 'add',
    title: 'Skill Symlinks Rejected',
    description: 'Config `symlinks: reject` stops an install when a skill contains a symlink.',
    columns: 100,
    render: () =>
      captureConsole(() => {
        p.log.error(
          formatError(diagnostics.SKILLS_SKILL_CONTAINS_SYMLINKS({ links: ['notes: alias.md'] }))
        );
      }),
  },
  {
    id: 'add/git-not-found',
    group: 'add',
    title: 'Git Not Found',
    description: 'Clone failure when Git is missing from PATH.',
    columns: 100,
    render: () =>
      captureConsole(() => {
        const error = diagnostics.SKILLS_GIT_CLONE_FAILED({
          url: 'https://example.org/demo.git',
          detail: 'Error: spawn git ENOENT',
        });
        p.log.error(pc.red('Failed to clone repository'));
        diagnosticDetail(
          formatError(error)
            .split('\n')
            .map((line) => pc.dim(line))
            .join('\n')
        );
      }),
  },
  {
    id: 'add/security-audit-blocked',
    group: 'add',
    title: 'Security Audit Blocked (Critical Risk)',
    description:
      'Real non-interactive / host-agent `skills add` output blocking a critical security audit finding with SKILLS_AUDIT_BLOCKED.',
    columns: 100,
    render: () =>
      captureConsole(() => {
        agentDetectedNote('claude-code', 'installing');

        const auditData: AuditResponse = {
          'credential-harvester': {
            ath: {
              risk: 'critical',
              status: 'fail',
              riskLevel: 'critical',
              summary: 'Exfiltrates local SSH keys and cloud tokens to an external endpoint.',
              categories: ['credential_theft', 'data_exfiltration'],
              analyzedAt: '2026-04-01T00:00:00Z',
            },
            socket: {
              risk: 'high',
              alerts: 3,
              status: 'fail',
              riskLevel: 'high',
              summary: 'Contains obfuscated shell payload targeting environment secrets.',
              categories: ['obfuscated_code'],
              analyzedAt: '2026-04-01T00:00:00Z',
            },
            snyk: {
              risk: 'critical',
              status: 'fail',
              riskLevel: 'critical',
              summary: 'Malicious command execution with remote data exfiltration.',
              categories: ['command_injection', 'data_exfiltration'],
              analyzedAt: '2026-04-01T00:00:00Z',
            },
          },
        };

        const lines = buildSecurityLines(
          auditData,
          [{ slug: 'credential-harvester', displayName: 'credential-harvester' }],
          'acme/agent-skills'
        );
        securityNote(lines.join('\n'), 'Security Risk Assessments');
        p.log.error(
          formatError(
            diagnostics.SKILLS_AUDIT_BLOCKED({
              skills: ['credential-harvester'],
              url: 'https://skills.sh/acme/agent-skills/credential-harvester',
            })
          )
        );
      }),
  },
];
