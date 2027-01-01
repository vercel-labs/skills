import '../env.ts';
import type { PreviewScene } from '../types.ts';
import { addOutputScenes } from './add-output.scene.ts';
import { clackPromptScenes } from './clack-prompts.scene.ts';
import { cliBannerScenes } from './cli-banner.scene.ts';
import { commandOutputScenes } from './commands-output.scene.ts';
import { searchMultiselectScenes } from './search-multiselect.scene.ts';

export const allScenes: readonly PreviewScene[] = [
  ...cliBannerScenes,
  ...searchMultiselectScenes,
  ...clackPromptScenes,
  ...addOutputScenes,
  ...commandOutputScenes,
];

export function filterScenes(filter?: string): readonly PreviewScene[] {
  if (!filter) return allScenes;
  const query = filter.trim().toLowerCase();
  return allScenes.filter(
    (scene) =>
      scene.id.toLowerCase().includes(query) ||
      scene.group.toLowerCase().includes(query) ||
      scene.title.toLowerCase().includes(query)
  );
}
