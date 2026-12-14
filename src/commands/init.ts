import { writeFileSync, existsSync, mkdirSync } from 'fs';
import { basename, join, relative, sep } from 'path';
import { stringify as stringifyYaml } from 'yaml';
import { DIM, RESET, TEXT } from '../ui/color.ts';
import { verifyCliArgs } from './args.ts';

export function parseInitOptions(args: string[]): { name?: string } {
  const { positionals } = verifyCliArgs(args, {});
  return { name: positionals[0] };
}

/** `skills init [name]`: write a SKILL.md template into the cwd or a new `<name>/` folder. */
export function runInit(args: string[], parsed = parseInitOptions(args)): void {
  const cwd = process.cwd();
  const skillDir = parsed.name ? join(cwd, parsed.name) : cwd;
  const skillName = basename(skillDir);
  const skillFile = join(skillDir, 'SKILL.md');
  const displayPath = relative(cwd, skillFile).split(sep).join('/');

  if (existsSync(skillFile)) {
    console.log(`${TEXT}Skill already exists at ${DIM}${displayPath}${RESET}`);
    return;
  }

  if (parsed.name) {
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
  ${DIM}URL:${RESET}     Host the file, then ${TEXT}npx skills add https://example.com/${displayPath}${RESET}

Browse existing skills for inspiration at ${TEXT}https://skills.sh/${RESET}
`
  );
}
