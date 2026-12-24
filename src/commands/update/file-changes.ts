import { basename } from 'path';
import { agents } from '../../agents/definitions.ts';
import { getCanonicalPath, getInstallPath } from '../../agents/installer.ts';
import { collectSkillFolderFiles, hashSkillFiles, type HashedFile } from '../../skills/hash.ts';
import { sanitizeMetadata } from '../../skills/sanitize.ts';
import type { Skill } from '../../types.ts';
import { DIM, RESET, TEXT } from '../../ui/color.ts';
import { sourceSkillFiles, type InstallPlacement } from '../add/pipeline.ts';

/** List file changes between installed and incoming files, one line per `node_modules` folder. */
export function describeFileChanges(installed: HashedFile[], incoming: HashedFile[]): string[] {
  const fingerprints = (files: HashedFile[]) =>
    new Map(files.map((file) => [file.path.split('\\').join('/'), hashSkillFiles([file])]));
  const before = fingerprints(installed);
  const after = fingerprints(incoming);

  const lines: string[] = [];
  const bundledCounts = new Map<string, number>();
  for (const path of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    if (before.get(path) === after.get(path)) continue;
    const marker = !before.has(path) ? '+' : !after.has(path) ? '-' : '~';
    const bundledFolder = /^(?:.*?\/)?node_modules\//.exec(path)?.[0];
    if (bundledFolder) {
      const line = `${marker} ${bundledFolder}`;
      bundledCounts.set(line, (bundledCounts.get(line) ?? 0) + 1);
    } else {
      lines.push(`${marker} ${path}`);
    }
  }
  for (const [line, count] of bundledCounts) {
    lines.push(`${line} (${count} ${count === 1 ? 'file' : 'files'})`);
  }
  return lines.map(sanitizeMetadata);
}

/** Print what an update changes on disk. Unreadable sources are left for the install to report. */
export async function printFileChanges(skill: Skill, placement: InstallPlacement): Promise<void> {
  const target = placement.targets[0];
  if (!target) return;
  const { global, cwd } = placement;
  const installedPath =
    placement.mode === 'copy'
      ? getInstallPath(skill.name, target.agent, { global, cwd, subagent: target.subagent })
      : getCanonicalPath(skill.name, { global, cwd, ...target });
  const installed = await collectSkillFolderFiles(installedPath).catch(() => []);
  const { transformSkillMd } = agents[target.agent];
  const incoming = await sourceSkillFiles(skill)
    .then((files) =>
      Promise.all(
        files.map(async (file) =>
          transformSkillMd && basename(file.path).toLowerCase() === 'skill.md'
            ? { ...file, content: await transformSkillMd(file.content.toString()) }
            : file
        )
      )
    )
    .catch(() => null);
  if (!incoming) return;

  const changes = describeFileChanges(installed, incoming);
  if (changes.length === 0) return;
  console.log(`${TEXT}Changes to ${sanitizeMetadata(skill.name)}:${RESET}`);
  for (const change of changes) console.log(`  ${DIM}${change}${RESET}`);
}
