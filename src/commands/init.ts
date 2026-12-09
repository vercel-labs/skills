import { writeFileSync, existsSync, mkdirSync } from 'fs';
import { basename, join } from 'path';
import { stringify as stringifyYaml } from 'yaml';
import { DIM, RESET, TEXT } from '../ui/color.ts';
import { verifyCliArgs } from './args.ts';

export const parseInitOptions = (args: string[]): { name?: string } => ({
  name: verifyCliArgs(args, {}).positionals[0],
});

export function runInit(args: string[], parsed = parseInitOptions(args)): void {
  const cwd = process.cwd();
  const hasName = parsed.name !== undefined;
  const name = parsed.name || basename(cwd);
  const dir = hasName ? join(cwd, name) : cwd;
  const file = join(dir, 'SKILL.md');
  const display = hasName ? `${name}/SKILL.md` : 'SKILL.md';
  if (existsSync(file))
    return console.log(`${TEXT}Skill already exists at ${DIM}${display}${RESET}`);
  if (hasName) mkdirSync(dir, { recursive: true });
  writeFileSync(
    file,
    `---\nname: ${stringifyYaml(name).trimEnd()}\ndescription: A brief description of what this skill does\n---\n\n# ${name}\n\nInstructions for the agent to follow when this skill is activated.\n\n## When to use\n\nDescribe when this skill should be used.\n\n## Instructions\n\n1. First step\n2. Second step\n3. Additional steps as needed\n`
  );
  console.log(
    `${TEXT}Initialized skill: ${DIM}${name}${RESET}\n\n${DIM}Created:${RESET}\n  ${display}\n\n${DIM}Next steps:${RESET}\n  1. Edit ${TEXT}${display}${RESET} to define your skill instructions\n  2. Update the ${TEXT}name${RESET} and ${TEXT}description${RESET} in the frontmatter\n\n${DIM}Publishing:${RESET}\n  ${DIM}GitHub:${RESET}  Push to a repo, then ${TEXT}npx skills add <owner>/<repo>${RESET}\n  ${DIM}URL:${RESET}     Host the file, then ${TEXT}npx skills add https://example.com/${display}${RESET}\n\nBrowse existing skills for inspiration at ${TEXT}https://skills.sh/${RESET}\n`
  );
}
