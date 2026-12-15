import '../env.ts';
import type { Story } from '../types.ts';
import { addOutputStories } from './add-output.story.ts';
import { clackPromptStories } from './clack-prompts.story.ts';
import { cliBannerStories } from './cli-banner.story.ts';
import { commandOutputStories } from './commands-output.story.ts';
import { searchMultiselectStories } from './search-multiselect.story.ts';

export const allStories: readonly Story[] = [
  ...cliBannerStories,
  ...searchMultiselectStories,
  ...clackPromptStories,
  ...addOutputStories,
  ...commandOutputStories,
];

export function filterStories(filter?: string): readonly Story[] {
  if (!filter) return allStories;
  const query = filter.trim().toLowerCase();
  return allStories.filter(
    (story) =>
      story.id.toLowerCase().includes(query) ||
      story.group.toLowerCase().includes(query) ||
      story.title.toLowerCase().includes(query)
  );
}
