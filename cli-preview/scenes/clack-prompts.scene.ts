import '../env.ts';
import * as clack from '@clack/prompts';
import { diagnostics } from '../../src/diagnostics.ts';
import { reportFlaggedAudit, type FlaggedSkillAudit } from '../../src/security/audit.ts';
import { agentDetectedNote, p, withClackWarnings } from '../../src/ui/prompts.ts';
import { captureClackPrompt, captureConsole } from '../harness.ts';
import type { PreviewScene } from '../types.ts';

export const clackPromptScenes: readonly PreviewScene[] = [
  {
    id: 'prompt/clack-scope-select',
    group: 'prompt',
    title: 'Clack Select (Installation Scope)',
    description: 'Real @clack/prompts select for Project vs Global scope, navigated to Global.',
    columns: 100,
    render: () =>
      captureClackPrompt(
        ({ input, output, signal }) =>
          clack.select({
            message: 'Installation scope',
            options: [
              {
                value: 'project',
                label: 'Project',
                hint: 'Install in current directory (committed with your project)',
              },
              {
                value: 'global',
                label: 'Global',
                hint: 'Install in home directory (available across all projects)',
              },
            ],
            input,
            output,
            signal,
          }),
        [{ type: 'key', name: 'down' }]
      ),
  },
  {
    id: 'prompt/clack-mode-select',
    group: 'prompt',
    title: 'Clack Select (Install Mode)',
    description: 'Real @clack/prompts select for Symlink (Recommended) vs Copy install mode.',
    columns: 100,
    render: () =>
      captureClackPrompt(({ input, output, signal }) =>
        clack.select({
          message: 'Installation method',
          options: [
            {
              value: 'symlink',
              label: 'Symlink (Recommended)',
              hint: 'Single source of truth in .agents/skills, easy updates',
            },
            {
              value: 'copy',
              label: 'Copy to all agents',
              hint: 'Independent copies for each agent directory',
            },
          ],
          input,
          output,
          signal,
        })
      ),
  },
  {
    id: 'prompt/clack-confirm-overwrite',
    group: 'prompt',
    title: 'Clack Confirm (Proceed with Installation)',
    description: 'Real @clack/prompts confirm prompt before overwriting existing skills.',
    columns: 100,
    render: () =>
      captureClackPrompt(({ input, output, signal }) =>
        clack.confirm({
          message: 'Proceed with installation? (1 existing skill will be overwritten)',
          initialValue: true,
          input,
          output,
          signal,
        })
      ),
  },
  {
    id: 'prompt/clack-agent-detected',
    group: 'prompt',
    title: 'Agent Detected Note',
    description: 'Real agentDetectedNote banner shown when running inside a host coding agent.',
    columns: 100,
    render: () =>
      captureConsole(() => {
        agentDetectedNote('Claude Code', 'installing');
      }),
  },
  {
    id: 'prompt/clack-audit-flagged',
    group: 'prompt',
    title: 'Clack Audit Flagged Confirmation',
    description:
      'Real `reportFlaggedAudit` inside `withClackWarnings` followed by `@clack/prompts` confirmation in a `skills update` flow.',
    columns: 100,
    render: async () => {
      const url = 'https://skills.sh/vercel-labs/agent-browser/agent-browser';
      const flaggedAudit: FlaggedSkillAudit = {
        skill: {
          name: 'agent-browser',
          description: 'Browser automation skill',
          path: '/skills/agent-browser',
        },
        source: 'vercel-labs/agent-browser',
        slug: 'agent-browser',
        url,
        findings: [
          {
            providerKey: 'snyk',
            provider: 'Snyk',
            shortSummary: 'Snyk: medium risk',
            label: 'WARN · MEDIUM',
            status: 'warn',
            severity: 'medium',
            summary: 'Risk: MEDIUM · 2 issues',
            categories: [],
            reviewUrl: `${url}/security/snyk`,
          },
        ],
        diagnostic: diagnostics.SKILLS_AUDIT_FLAGGED({
          skill: 'agent-browser',
          flagged: ['Snyk: medium risk'],
          url,
        }),
      };

      const prefix = await captureConsole(() => {
        p.log.step('Downloaded 2 sources', { spacing: 0 });
        withClackWarnings(() => reportFlaggedAudit(flaggedAudit));
      });
      const prompt = await captureClackPrompt(({ input, output, signal }) =>
        clack.confirm({
          message: 'Install the update for agent-browser anyway?',
          initialValue: false,
          input,
          output,
          signal,
        })
      );
      return `${prefix}${prompt}`;
    },
  },
];
