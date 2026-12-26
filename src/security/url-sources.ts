import { diagnostics } from '../diagnostics.ts';

export function assertUrlSourcesEnabled(): void {
  if (process.env.SKILLS_DISABLE_URL_SOURCES === '1') {
    throw diagnostics.SKILLS_URL_SOURCES_DISABLED();
  }
}
