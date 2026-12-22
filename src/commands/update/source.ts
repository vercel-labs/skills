import { isCommitSha } from '../../sources/git.ts';
import { GITHUB_FULL_NAME, parseSource } from '../../sources/parser.ts';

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
  if (skillPath.includes('#')) return false; // A literal # would start a Git ref fragment.
  if (/^(?:git@|ssh:\/\/)/.test(source) || source.endsWith('.git')) return false;
  if (/^https?:\/\//.test(source)) {
    // GitLab interprets extra path segments as nested groups.
    return URL.parse(source)?.hostname === 'github.com';
  }
  return true;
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
