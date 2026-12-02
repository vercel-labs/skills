import { initializeSkill } from '../skills/init.ts';
import type { BaseOptions, InitResult } from './types.ts';

/** Create a SKILL.md template and return its absolute path. */
export async function initSkill(name?: string, options: BaseOptions = {}): Promise<InitResult> {
  const { path, created } = await initializeSkill(
    options.cwd ?? process.cwd(),
    name,
    options.signal
  );
  return Object.freeze({ path, created });
}
