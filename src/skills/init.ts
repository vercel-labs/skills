import { mkdir, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { stringify as stringifyYaml } from 'yaml';
import { diagnostics } from '../diagnostics.ts';

export async function initializeSkill(cwd: string, name?: string, signal?: AbortSignal) {
  signal?.throwIfAborted();

  const project = resolve(cwd);
  const skillName = name || basename(project);
  const hasName = name !== undefined;
  const skillDir = hasName ? resolve(project, skillName) : project;
  const fromProject = relative(project, skillDir);
  if (
    isAbsolute(skillName) ||
    isAbsolute(fromProject) ||
    fromProject === '..' ||
    fromProject.startsWith(`..${sep}`)
  ) {
    throw diagnostics.SKILLS_INIT_NAME_OUTSIDE_CWD({ name: skillName });
  }
  const path = join(skillDir, 'SKILL.md');
  const displayPath = hasName ? `${skillName}/SKILL.md` : 'SKILL.md';

  const skillContent = `---
name: ${stringifyYaml(skillName).trimEnd()}
description: A brief description of what this skill does
---

# ${skillName}

Instructions for the agent to follow when this skill is activated.

## When to use

Describe when this skill should be used.

## Instructions

1. First step
2. Second step
3. Additional steps as needed
`;

  try {
    if (hasName) await mkdir(skillDir, { recursive: true });
    signal?.throwIfAborted();
    try {
      await writeFile(path, skillContent, { flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        return { path, skillName, displayPath, created: false };
      }
      throw error;
    }
  } catch (error) {
    signal?.throwIfAborted();
    throw diagnostics.SKILLS_INIT_FAILED({
      path,
      detail: error instanceof Error ? error.message : String(error),
      cause: error,
    });
  }

  return { path, skillName, displayPath, created: true };
}
