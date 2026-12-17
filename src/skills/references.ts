import { lstat, readdir, readFile, writeFile } from 'fs/promises';
import { join, relative, sep } from 'path';
import type { Skill } from '../types.ts';

export interface SkillReferenceMatch {
  file: string;
  line: number;
  oldName: string;
  newName?: string;
  kind: 'relative-link' | 'slash-command' | 'skill-tool' | 'backtick';
}

const SKIP_DIRS = new Set(['.git', 'node_modules']);

const RELATIVE_LINK_RE = /\.\.\/([^/\s)"'>`]+)\//g;
const SLASH_COMMAND_RE = /(^|[\s(`"'])\/([^\s)`"',:;!?/]+?)(?=$|[\s)`"',.:;!?])/g;
const SKILL_TOOL_RE = /Skill\s+tool\b[^\n]*?(["'])([^"'\n]+)\1/g;
const BACKTICK_RE = /`([^`\n]+)`/g;

/**
 * Build a map of `originalSkillName -> installedSkillName` from the current
 * selection's `--rename` metadata and existing lockfile entries.
 * Current `skills` entries take precedence over `lockSkills`.
 */
export function buildSiblingRenameMap(
  skills: readonly Skill[],
  lockSkills?: Readonly<Record<string, { skillName?: string }>>
): Map<string, string> {
  const map = new Map<string, string>();
  if (lockSkills) {
    for (const [installedName, entry] of Object.entries(lockSkills)) {
      if (entry.skillName) {
        map.set(entry.skillName, installedName);
      }
    }
  }
  for (const skill of skills) {
    if (skill.renamedFrom) {
      map.set(skill.renamedFrom, skill.name);
    }
  }
  return map;
}

async function collectMarkdownFiles(skillDir: string): Promise<string[]> {
  let rootStat;
  try {
    rootStat = await lstat(skillDir);
  } catch {
    return [];
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return [];
  }

  const files: string[] = [];

  async function walk(dir: string): Promise<void> {
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      return;
    }
    entries.sort();

    for (const entry of entries) {
      const fullPath = join(dir, entry);
      let entryStat;
      try {
        entryStat = await lstat(fullPath);
      } catch {
        continue;
      }

      if (entryStat.isSymbolicLink()) {
        continue;
      }

      if (entryStat.isDirectory()) {
        if (!SKIP_DIRS.has(entry)) {
          await walk(fullPath);
        }
        continue;
      }

      if (entryStat.isFile() && entry.toLowerCase().endsWith('.md')) {
        files.push(fullPath);
      }
    }
  }

  await walk(skillDir);
  return files;
}

function overlaps(
  start: number,
  end: number,
  spans: ReadonlyArray<readonly [number, number]>
): boolean {
  for (const [s, e] of spans) {
    if (start < e && end > s) {
      return true;
    }
  }
  return false;
}

function matchLineReferences(
  line: string,
  lineNumber: number,
  relPath: string,
  targetNames: ReadonlySet<string>,
  renameMap?: ReadonlyMap<string, string>,
  selfOriginalName?: string
): SkillReferenceMatch[] {
  const matches: SkillReferenceMatch[] = [];
  const slashCommandSpans: Array<readonly [number, number]> = [];

  const isTarget = (name: string): boolean => name !== selfOriginalName && targetNames.has(name);

  const pushMatch = (oldName: string, kind: SkillReferenceMatch['kind']): void => {
    const newName = renameMap?.get(oldName);
    matches.push({
      file: relPath,
      line: lineNumber,
      oldName,
      ...(newName !== undefined ? { newName } : {}),
      kind,
    });
  };

  RELATIVE_LINK_RE.lastIndex = 0;
  for (const m of line.matchAll(RELATIVE_LINK_RE)) {
    const oldName = m[1]!;
    if (isTarget(oldName)) {
      pushMatch(oldName, 'relative-link');
    }
  }

  SLASH_COMMAND_RE.lastIndex = 0;
  for (const m of line.matchAll(SLASH_COMMAND_RE)) {
    const prefix = m[1]!;
    const oldName = m[2]!;
    if (isTarget(oldName)) {
      const start = (m.index ?? 0) + prefix.length;
      const end = start + 1 + oldName.length;
      slashCommandSpans.push([start, end]);
      pushMatch(oldName, 'slash-command');
    }
  }

  SKILL_TOOL_RE.lastIndex = 0;
  for (const m of line.matchAll(SKILL_TOOL_RE)) {
    const oldName = m[2]!;
    if (isTarget(oldName)) {
      pushMatch(oldName, 'skill-tool');
    }
  }

  BACKTICK_RE.lastIndex = 0;
  for (const m of line.matchAll(BACKTICK_RE)) {
    const oldName = m[1]!;
    const start = m.index ?? 0;
    const end = start + m[0].length;
    if (overlaps(start, end, slashCommandSpans)) {
      continue;
    }
    if (isTarget(oldName)) {
      pushMatch(oldName, 'backtick');
    }
  }

  return matches;
}

/**
 * Detect references to sibling skill names across regular `.md` files in `skillDir`.
 */
export async function detectCrossSkillReferences(
  skillDir: string,
  siblingNames: ReadonlySet<string>,
  renameMap?: ReadonlyMap<string, string>,
  selfOriginalName?: string
): Promise<SkillReferenceMatch[]> {
  if (siblingNames.size === 0) return [];

  const mdFiles = await collectMarkdownFiles(skillDir);
  const allMatches: SkillReferenceMatch[] = [];

  for (const fullPath of mdFiles) {
    const content = await readFile(fullPath, 'utf-8');
    const relPath = relative(skillDir, fullPath).split(sep).join('/');
    const lines = content.split(/\r?\n/);

    for (let i = 0; i < lines.length; i++) {
      const lineMatches = matchLineReferences(
        lines[i]!,
        i + 1,
        relPath,
        siblingNames,
        renameMap,
        selfOriginalName
      );
      allMatches.push(...lineMatches);
    }
  }

  return allMatches;
}

function rewriteLineReferences(
  line: string,
  renameMap: ReadonlyMap<string, string>,
  selfOriginalName?: string
): { line: string; replacements: number } {
  let replacements = 0;

  const getNewName = (oldName: string): string | undefined => {
    if (oldName === selfOriginalName) return undefined;
    const next = renameMap.get(oldName);
    if (!next || next === oldName) return undefined;
    return next;
  };

  let updated = line.replace(RELATIVE_LINK_RE, (full, oldName: string) => {
    const next = getNewName(oldName);
    if (!next) return full;
    replacements += 1;
    return `../${next}/`;
  });

  updated = updated.replace(SLASH_COMMAND_RE, (full, prefix: string, oldName: string) => {
    const next = getNewName(oldName);
    if (!next) return full;
    replacements += 1;
    return `${prefix}/${next}`;
  });

  updated = updated.replace(SKILL_TOOL_RE, (full, quote: string, oldName: string) => {
    const next = getNewName(oldName);
    if (!next) return full;
    replacements += 1;
    const suffix = `${quote}${oldName}${quote}`;
    return `${full.slice(0, full.length - suffix.length)}${quote}${next}${quote}`;
  });

  updated = updated.replace(BACKTICK_RE, (full, oldName: string) => {
    const next = getNewName(oldName);
    if (!next) return full;
    replacements += 1;
    return `\`${next}\``;
  });

  return { line: updated, replacements };
}

/**
 * Rewrite cross-skill references in regular `.md` files under `skillDir`
 * according to `renameMap` (excluding `selfOriginalName`).
 */
export async function rewriteCrossSkillReferences(
  skillDir: string,
  renameMap: ReadonlyMap<string, string>,
  selfOriginalName?: string
): Promise<{ filesModified: number; replacements: number }> {
  if (renameMap.size === 0) {
    return { filesModified: 0, replacements: 0 };
  }

  const mdFiles = await collectMarkdownFiles(skillDir);
  let filesModified = 0;
  let totalReplacements = 0;

  for (const fullPath of mdFiles) {
    const content = await readFile(fullPath, 'utf-8');
    const parts = content.split(/(\r?\n)/);
    let fileReplacements = 0;

    for (let i = 0; i < parts.length; i += 2) {
      const { line, replacements } = rewriteLineReferences(parts[i]!, renameMap, selfOriginalName);
      parts[i] = line;
      fileReplacements += replacements;
    }

    if (fileReplacements > 0) {
      const nextContent = parts.join('');
      if (nextContent !== content) {
        await writeFile(fullPath, nextContent, 'utf-8');
        filesModified += 1;
        totalReplacements += fileReplacements;
      }
    }
  }

  return { filesModified, replacements: totalReplacements };
}
