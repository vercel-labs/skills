import { writeFileSync, existsSync, mkdirSync } from 'fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'path';
import { stringify as stringifyYaml } from 'yaml';
import { diagnostics } from '../diagnostics.ts';
import { findSkillMdFile } from '../skills/discovery.ts';
import { DIM, RESET, TEXT } from '../ui/color.ts';
import { verifyCliArgs } from './args.ts';

export function parseInitOptions(args: string[]): { name?: string } {
  const { positionals } = verifyCliArgs(args, {});
  return { name: positionals[0] };
}

export async function runInit(args: string[], parsed = parseInitOptions(args)): Promise<void> {
  const cwd = process.cwd();
  const name = parsed.name ?? '';
  const skillDir = resolve(cwd, name);
  const skillName = basename(skillDir);

  if (!skillName) {
    throw diagnostics.SKILLS_INVALID_OPTION_VALUE({
      option: 'name',
      expected: 'a directory path with a skill name',
    });
  }

  const skillFile = (await findSkillMdFile(skillDir)) ?? join(skillDir, 'SKILL.md');
  const relativeFile = relative(cwd, skillFile);
  const isInsideCwd =
    relativeFile !== '..' && !relativeFile.startsWith(`..${sep}`) && !isAbsolute(relativeFile);
  const displayPath = isInsideCwd ? relativeFile.split(sep).join('/') : skillFile;
  const exampleUrlPath = isInsideCwd ? displayPath : `${skillName}/SKILL.md`;

  if (existsSync(skillFile)) {
    console.log(`${TEXT}Skill already exists at ${DIM}${displayPath}${RESET}`);
    return;
  }

  if (name) {
    mkdirSync(skillDir, { recursive: true });
  }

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

  writeFileSync(skillFile, skillContent);

  console.log(
    `${TEXT}Initialized skill: ${DIM}${skillName}${RESET}

${DIM}Created:${RESET}
  ${displayPath}

${DIM}Next steps:${RESET}
  1. Edit ${TEXT}${displayPath}${RESET} to define your skill instructions
  2. Update the ${TEXT}name${RESET} and ${TEXT}description${RESET} in the frontmatter

${DIM}Publishing:${RESET}
  ${DIM}GitHub:${RESET}  Push to a repo, then ${TEXT}npx skills add <owner>/<repo>${RESET}
  ${DIM}URL:${RESET}     Host the file, then ${TEXT}npx skills add https://example.com/${exampleUrlPath}${RESET}

Browse existing skills for inspiration at ${TEXT}https://skills.sh/${RESET}
`
  );
}
