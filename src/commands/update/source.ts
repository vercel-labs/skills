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

/**
 * Derive the skill's folder path from a SKILL.md-terminated skillPath.
 * Returns '' when the skill lives at the repo root.
 */
function deriveSkillFolder(skillPath: string): string {
  let folder = skillPath.replace(/\\/g, '/').replace(/\/+/g, '/');
  const lower = folder.toLowerCase();
  if (lower.endsWith('/skill.md')) {
    folder = folder.slice(0, -9);
  } else if (lower === 'skill.md') {
    folder = '';
  }
  if (folder.endsWith('/')) {
    folder = folder.slice(0, -1);
  }
  return folder;
}

/**
 * Whether a skill folder can be safely appended to the given source as a
 * subpath. Only true for sources the source-parser can resolve as a
 * GitHub/GitLab tree URL — owner/repo shorthand or an HTTPS URL on those
 * hosts. Full SSH URLs (`git@host:owner/repo.git` or `ssh://...`) and generic Git URLs
 * (anything ending in `.git`, or hosts other than github.com/gitlab.com)
 * cannot have a subpath appended without producing an unclonable URL.
 */
function supportsAppendedSubpath(source: string): boolean {
  if (/^(?:git@|ssh:\/\/)/.test(source) || source.endsWith('.git')) return false;
  if (/^https?:\/\//.test(source)) {
    const hostname = URL.parse(source)?.hostname;
    return hostname === 'github.com' || hostname === 'gitlab.com';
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

/** Match a source without replacing the repository URL or ref in the lock. */
export function matchesUpdateSource(
  entry: Partial<UpdateSourceEntry> & { sourceBaseUrl?: string },
  source?: string
): boolean {
  if (source === undefined) return true;
  if (source === entry.sourceUrl || source === entry.sourceBaseUrl) return true;

  // Older generic Git and GitLab locks could record an ambiguous owner/repo
  // in `source`. Match those entries using the original full URL instead.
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
  return ref ? `${sourceUrl}#${ref}` : sourceUrl;
}

/** Compare the two checked revisions, even if the upstream branch has since moved. */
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
  // Older project locks normalized both generic Git and GitLab sources to an
  // owner/repo shorthand. Without the original URL, treating either one as a
  // source would incorrectly redirect the operation to GitHub.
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
  if (!skillPath || !supportsAppendedSubpath(source)) {
    return formatSourceInput(source, ref);
  }
  const folder = deriveSkillFolder(skillPath);
  return formatSourceInput(folder ? `${source}/${folder}` : source, ref);
}

/** Build a cloneable repository URL for project update source checks. */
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
  return source !== null && !supportsAppendedSubpath(source);
}

/**
 * The locked skill folder to discover from when the install source cannot
 * carry it (generic Git and SSH URLs). The whole repository is cloned, so the
 * folder is applied after cloning instead, and a same-name mirror elsewhere in
 * the repository is never picked up.
 */
export function lockedSubpathForUpdate(entry: LocalUpdateSourceEntry): string | undefined {
  if (!entry.skillPath || !shouldUseFullDepthForUpdate(entry)) return undefined;
  return deriveSkillFolder(entry.skillPath) || undefined;
}

/**
 * Build the source argument for `skills add` during update.
 * Uses shorthand form for path-targeted updates to avoid branch/path ambiguity.
 */
export function buildUpdateInstallSource(entry: UpdateSourceEntry): string | null {
  const source = getSourceForEntry(entry, !entry.skillPath);
  return formatSourceWithPath(source, entry.skillPath, entry.ref);
}

/**
 * Build the source argument for `skills add` during project-level update.
 * Returns null for legacy generic-Git or GitLab lock entries whose source was
 * normalized to an ambiguous owner/repo shorthand. Those entries lack the
 * original host, so reinterpreting them as GitHub would be unsafe.
 */
export function buildLocalUpdateSource(entry: LocalUpdateSourceEntry): string | null {
  return formatSourceWithPath(getLocalSource(entry), entry.skillPath, entry.ref);
}
