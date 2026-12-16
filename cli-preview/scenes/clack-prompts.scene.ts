import '../env.ts';
import * as clack from '@clack/prompts';
import { agentDetectedNote } from '../../src/ui/prompts.ts';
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
];
