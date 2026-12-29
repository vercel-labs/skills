import '../env.ts';
import { captureCli } from '../harness.ts';
import type { PreviewScene } from '../types.ts';

export const cliBannerScenes: readonly PreviewScene[] = [
  {
    id: 'cli/banner',
    group: 'cli',
    title: 'CLI Banner',
    description: 'Default `skills` banner with 6-shade 256-color ASCII logo and command overview.',
    columns: 100,
    render: () => captureCli([], { columns: 100 }),
  },
  {
    id: 'cli/help',
    group: 'cli',
    title: 'CLI Help',
    description:
      'Full `skills --help` reference including the interactive add override and JSON options.',
    columns: 100,
    render: () => captureCli(['--help'], { columns: 100 }),
  },
  {
    id: 'cli/remove-help',
    group: 'cli',
    title: 'Remove Help',
    description: 'Options and examples shown by `skills rm --help`.',
    columns: 100,
    render: () => captureCli(['rm', '--help'], { columns: 100 }),
  },
];
