import { stripTerminalEscapes } from '../../skills/sanitize.ts';
import { isCommitSha } from '../../sources/git.ts';
import { GITHUB_FULL_NAME, parseSource } from '../../sources/parser.ts';
import type { AgentType } from '../../types.ts';

export interface UpdateSourceEntry {
  source: string;
  sourceUrl?: string;
  sourceType?: string;
  ref?: string;
  skillPath?: string;
}

export interface LocalUpdateSourceEntry extends UpdateSourceEntry {}

function isBareShorthand(source: string): boolean {
  return !source.includes(':') && !source.startsWith('.') && !source.startsWith('/');
}

function isGenericGitOrGitLab(sourceType?: string): boolean {
  return sourceType === 'git' || sourceType === 'gitlab';
}

function deriveSkillFolder(skillPath: string): string {
  return skillPath
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/(?:^|\/)skill\.md$/i, '')
    .replace(/\/$/, '');
}

/** Only append folders that the parser can distinguish from the repository and ref. */
function supportsAppendedSubpath(source: string, skillPath: string): boolean {
  // Only owner/repo shorthand accepts a plain folder. A # starts a ref, and
  // colons or line breaks prevent the parser from recognizing the shorthand.
  return (
    GITHUB_FULL_NAME.test(source) &&
    !source.endsWith('.git') &&
    !/[#:\r\n\u2028\u2029]/.test(skillPath)
  );
}

function normalizeGitHubSource(source: string, allowShorthand = true): string | undefined {
  const normalizedUrl = source
    .replace(/^git@github\.com:/i, 'ssh://git@github.com/')
    .replace(/^(?:www\.)?github\.com\//i, 'https://github.com/');
  const parsedUrl = URL.parse(normalizedUrl);
  let repoPath = source;
  if (parsedUrl) {
    const host = parsedUrl.hostname.toLowerCase();
    const githubSshOverHttps =
      parsedUrl.protocol === 'ssh:' && host === 'ssh.github.com' && parsedUrl.port === '443';
    const publicGitHub =
      (host === 'github.com' || host === 'www.github.com') &&
      ['http:', 'https:', 'ssh:'].includes(parsedUrl.protocol) &&
      (!parsedUrl.port || (parsedUrl.protocol === 'ssh:' && parsedUrl.port === '22'));
    if ((!publicGitHub && !githubSshOverHttps) || parsedUrl.search || parsedUrl.hash) {
      return undefined;
    }
    repoPath = parsedUrl.pathname.slice(1);
  } else if (!allowShorthand) {
    return undefined;
  }
  const repoName = repoPath.replace(/\/$/, '').replace(/\.git$/i, '');
  return GITHUB_FULL_NAME.test(repoName) ? repoName.toLowerCase() : undefined;
}

export function matchesUpdateSource(
  entry: Partial<UpdateSourceEntry> & { sourceBaseUrl?: string },
  source?: string
): boolean {
  if (source === undefined) return true;
  if (source === entry.sourceUrl || source === entry.sourceBaseUrl) return true;

  // Match legacy generic Git/GitLab shorthand entries via `sourceUrl`.
  const isAmbiguous = isGenericGitOrGitLab(entry.sourceType) && isBareShorthand(source);
  if (!isAmbiguous && source === entry.source) return true;

  const entryUrl = entry.sourceUrl || entry.source;
  if ((entry.sourceType === 'github' || entry.sourceType === 'git') && entry.source) {
    const repo = normalizeGitHubSource(entryUrl!, entry.sourceType === 'github');
    if (repo) return repo === normalizeGitHubSource(source);
  }

  if (isGenericGitOrGitLab(entry.sourceType) && /^https?:\/\//i.test(source)) {
    const parsed = parseSource(source);
    return (
      parsed.type === entry.sourceType &&
      !parsed.ref &&
      !parsed.subpath &&
      !parsed.skillFilter &&
      parsed.url === entryUrl
    );
  }
  return false;
}

export function formatSourceInput(sourceUrl: string, ref?: string): string {
  return ref ? `${sourceUrl}#${encodeURIComponent(ref)}` : sourceUrl;
}

export function buildGitHubCompareUrl(
  cloneSource: string,
  installed?: string,
  upstream?: string
): string | undefined {
  if (
    !installed ||
    !upstream ||
    installed === upstream ||
    !isCommitSha(installed) ||
    !isCommitSha(upstream)
  ) {
    return;
  }
  const repo = normalizeGitHubSource(cloneSource, false);
  if (repo) return `https://github.com/${repo}/compare/${installed}..${upstream}`;
}

function getLocalSource(entry: LocalUpdateSourceEntry): string | null {
  if (entry.sourceUrl) return entry.sourceUrl;
  // Reject legacy generic Git/GitLab shorthand without `sourceUrl` so it cannot redirect to GitHub.
  if (isGenericGitOrGitLab(entry.sourceType) && isBareShorthand(entry.source)) {
    return null;
  }
  return entry.source;
}

function getSourceForEntry(entry: UpdateSourceEntry, preferSourceUrl = false): string | null {
  if (entry.sourceType && entry.sourceType !== 'github') {
    return getLocalSource(entry);
  }
  return (preferSourceUrl && entry.sourceUrl) || entry.source;
}

function formatSourceWithPath(
  source: string | null,
  skillPath?: string,
  ref?: string
): string | null {
  if (!source) return null;
  if (!skillPath || !supportsAppendedSubpath(source, skillPath)) {
    return formatSourceInput(source, ref);
  }
  const folder = deriveSkillFolder(skillPath);
  return formatSourceInput(folder ? `${source}/${folder}` : source, ref);
}

export function buildLocalCloneSource(entry: LocalUpdateSourceEntry): string | null {
  const source = getLocalSource(entry);
  if (!source) return null;
  if (entry.sourceType === 'github' && isBareShorthand(source)) {
    return `https://github.com/${source.replace(/\.git$/, '')}.git`;
  }
  return source;
}

export function shouldUseFullDepthForUpdate(entry: LocalUpdateSourceEntry): boolean {
  if (!entry.skillPath) return false;
  const source = getSourceForEntry(entry);
  return source !== null && !supportsAppendedSubpath(source, entry.skillPath);
}

/** Locked skill folder applied post-clone when the source cannot embed the subpath. */
export function lockedSubpathForUpdate(entry: LocalUpdateSourceEntry): string | undefined {
  if (!entry.skillPath || !shouldUseFullDepthForUpdate(entry)) return undefined;
  return deriveSkillFolder(entry.skillPath) || undefined;
}

export function buildUpdateInstallSource(entry: UpdateSourceEntry): string | null {
  const source = getSourceForEntry(entry, !entry.skillPath);
  return formatSourceWithPath(source, entry.skillPath, entry.ref);
}

/** Build update source for project locks; returns `null` for ambiguous legacy Git/GitLab shorthand without host. */
export function buildLocalUpdateSource(entry: LocalUpdateSourceEntry): string | null {
  return formatSourceWithPath(getLocalSource(entry), entry.skillPath, entry.ref);
}

const SAFE_UNQUOTED = /^[\w./][\w./:@+-]*$/;
const SAFE_WIN32_QUOTED = /^[\p{L}\p{N}\p{M} ._:/@+#'\\-]+$/u;

/** Quote a value for copy-paste shell hints, or return `null` when it cannot be safely represented. */
export function shellQuote(value: string, os: NodeJS.Platform = process.platform): string | null {
  if (/[\t\r\n\u2028\u2029]/.test(value)) return null;
  const text = stripTerminalEscapes(value);
  if (!text) return null;
  if (SAFE_UNQUOTED.test(text)) return text;
  if (os !== 'win32') return `'${text.replaceAll("'", `'\\''`)}'`;
  // Windows users may paste hints into cmd.exe or PowerShell; only double-quote values safe in both.
  return SAFE_WIN32_QUOTED.test(text) && !text.endsWith('\\') ? `"${text}"` : null;
}

export interface ReinstallSkill {
  name: string;
  skillName?: string;
  installMode?: 'copy';
  copyAgents?: AgentType[];
}

export interface ReinstallCommands {
  commands: string[];
  omitted: ReinstallSkill[];
}

function quoteReinstallArg(value: string, os: NodeJS.Platform): string | null {
  const clean = stripTerminalEscapes(value);
  // Leading `-` would be parsed as a CLI option (e.g. `--no-config`, `--all`), and `*` selects all skills.
  if (clean.startsWith('-') || clean === '*') return null;
  return shellQuote(value, os);
}

export function buildReinstallCommands(
  source: string,
  skills: ReinstallSkill[],
  isGlobal: boolean,
  os: NodeJS.Platform = process.platform
): ReinstallCommands {
  const quotedSource = quoteReinstallArg(source, os);
  if (!quotedSource) return { commands: [], omitted: [...skills] };
  // Renames and agent-specific copies need their own command, even for a shared source.
  const groups = Map.groupBy(skills, (skill) =>
    skill.skillName || skill.copyAgents?.length ? skill : skill.installMode
  );
  const commands: string[] = [];
  const omitted: ReinstallSkill[] = [];
  for (const group of groups.values()) {
    const { name, skillName, installMode, copyAgents } = group[0]!;
    const quotedRename = skillName ? quoteReinstallArg(name, os) : undefined;
    if (skillName && !quotedRename) {
      omitted.push(...group);
      continue;
    }
    const quotedSkills: string[] = [];
    for (const skill of group) {
      const quoted = quoteReinstallArg(skill.skillName ?? skill.name, os);
      if (quoted) quotedSkills.push(quoted);
      else omitted.push(skill);
    }
    if (quotedSkills.length === 0) continue;
    commands.push(
      [
        'npx skills add',
        quotedSource,
        '--skill',
        ...quotedSkills,
        ...(quotedRename ? ['--rename', quotedRename] : []),
        ...(copyAgents?.length ? ['--agent', ...copyAgents] : []),
        ...(installMode === 'copy' || copyAgents?.length ? ['--copy'] : []),
        ...(isGlobal ? ['-g'] : []),
        '-y',
      ].join(' ')
    );
  }
  return { commands, omitted };
}
