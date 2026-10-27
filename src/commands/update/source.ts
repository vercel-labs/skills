import { isCommitSha } from '../../sources/git.ts';
import { GITHUB_FULL_NAME, parseSource } from '../../sources/parser.ts';

export interface UpdateSourceEntry {
  source: string;
  sourceUrl?: string;
  sourceType?: string;
  ref?: string;
  skillPath?: string;
}

export interface LocalUpdateSourceEntry {
  source: string;
  sourceUrl?: string;
  sourceType?: string;
  ref?: string;
  skillPath?: string;
}

function normalizeGitHubSource(source: string, allowShorthand = true): string | undefined {
  const url = URL.parse(
    source
      .replace(/^git@github\.com:/i, 'ssh://git@github.com/')
      .replace(/^(?:www\.)?github\.com\//i, 'https://github.com/')
  );
  let path = source;
  if (url) {
    const host = url.hostname.toLowerCase();
    const githubSshOverHttps =
      url.protocol === 'ssh:' && host === 'ssh.github.com' && url.port === '443';
    const publicGitHub =
      ['github.com', 'www.github.com'].includes(host) &&
      ['http:', 'https:', 'ssh:'].includes(url.protocol) &&
      (!url.port || (url.protocol === 'ssh:' && url.port === '22'));
    if ((!publicGitHub && !githubSshOverHttps) || url.search || url.hash) return undefined;
    path = url.pathname.slice(1);
  } else if (!allowShorthand) return undefined;
  const name = path.replace(/\/$/, '').replace(/\.git$/i, '');
  return GITHUB_FULL_NAME.test(name) ? name.toLowerCase() : undefined;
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
  const ambiguous =
    (entry.sourceType === 'git' || entry.sourceType === 'gitlab') && isBareShorthand(source);
  if (!ambiguous && source === entry.source) return true;
  if ((entry.sourceType === 'github' || entry.sourceType === 'git') && entry.source) {
    const repo = normalizeGitHubSource(
      entry.sourceUrl || entry.source,
      entry.sourceType === 'github'
    );
    if (repo) return repo === normalizeGitHubSource(source);
  }

  if (
    (entry.sourceType === 'git' || entry.sourceType === 'gitlab') &&
    /^https?:\/\//i.test(source)
  ) {
    const parsed = parseSource(source);
    return (
      parsed.type === entry.sourceType &&
      !parsed.ref &&
      !parsed.subpath &&
      !parsed.skillFilter &&
      parsed.url === (entry.sourceUrl || entry.source)
    );
  }
  return false;
}

export function formatSourceInput(sourceUrl: string, ref?: string): string {
  if (!ref) {
    return sourceUrl;
  }
  return `${sourceUrl}#${ref}`;
}

/**
 * Derive the skill's folder path from a SKILL.md-terminated skillPath.
 * Returns '' when the skill lives at the repo root.
 */
function deriveSkillFolder(skillPath: string): string {
  let folder = skillPath;
  if (folder.endsWith('/SKILL.md')) {
    folder = folder.slice(0, -9);
  } else if (folder.endsWith('SKILL.md')) {
    folder = folder.slice(0, -8);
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
  if (source.startsWith('git@') || source.startsWith('ssh://')) return false;
  if (source.endsWith('.git')) return false;
  if (source.startsWith('http://') || source.startsWith('https://')) {
    try {
      const host = new URL(source).hostname;
      return host === 'github.com' || host === 'gitlab.com';
    } catch {
      return false;
    }
  }
  return true;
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
  const prefix = 'https://github.com/';
  if (!cloneSource.startsWith(prefix)) return;
  const repo = cloneSource.slice(prefix.length).replace(/\.git$/, '');
  if (GITHUB_FULL_NAME.test(repo)) return `${prefix}${repo}/compare/${installed}..${upstream}`;
}

function isBareShorthand(source: string): boolean {
  return !source.includes(':') && !source.startsWith('.') && !source.startsWith('/');
}

function getLocalSource(entry: LocalUpdateSourceEntry): string | null {
  if (entry.sourceUrl) {
    return entry.sourceUrl;
  }
  // Older project locks normalized both generic Git and GitLab sources to an
  // owner/repo shorthand. Without the original URL, treating either one as a
  // source would incorrectly redirect the operation to GitHub.
  const requiresSourceUrl = entry.sourceType === 'git' || entry.sourceType === 'gitlab';
  if (requiresSourceUrl && isBareShorthand(entry.source)) {
    return null;
  }
  return entry.source;
}

/** Build a cloneable repository URL for project update source checks. */
export function buildLocalCloneSource(entry: LocalUpdateSourceEntry): string | null {
  const source = getLocalSource(entry);
  if (!source) {
    return null;
  }
  if (entry.sourceType === 'github' && isBareShorthand(source)) {
    return `https://github.com/${source.replace(/\.git$/, '')}.git`;
  }
  return source;
}

export function shouldUseFullDepthForUpdate(entry: LocalUpdateSourceEntry): boolean {
  if (!entry.skillPath) return false;

  const source =
    entry.sourceType && entry.sourceType !== 'github' ? getLocalSource(entry) : entry.source;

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

function appendFolderAndRef(source: string, skillPath: string, ref?: string): string {
  if (!supportsAppendedSubpath(source)) {
    return formatSourceInput(source, ref);
  }
  const folder = deriveSkillFolder(skillPath);
  const withFolder = folder ? `${source}/${folder}` : source;
  return ref ? `${withFolder}#${ref}` : withFolder;
}

/**
 * Build the source argument for `skills add` during update.
 * Uses shorthand form for path-targeted updates to avoid branch/path ambiguity.
 */
export function buildUpdateInstallSource(entry: UpdateSourceEntry): string | null {
  if (!entry.skillPath) {
    const source =
      entry.sourceType && entry.sourceType !== 'github'
        ? getLocalSource(entry)
        : entry.sourceUrl || entry.source;
    if (!source) {
      return null;
    }
    return formatSourceInput(source, entry.ref);
  }
  const source =
    entry.sourceType && entry.sourceType !== 'github' ? getLocalSource(entry) : entry.source;
  if (!source) {
    return null;
  }
  return appendFolderAndRef(source, entry.skillPath, entry.ref);
}

/**
 * Build the source argument for `skills add` during project-level update.
 * Returns null for legacy generic-Git or GitLab lock entries whose source was
 * normalized to an ambiguous owner/repo shorthand. Those entries lack the
 * original host, so reinterpreting them as GitHub would be unsafe.
 */
export function buildLocalUpdateSource(entry: LocalUpdateSourceEntry): string | null {
  const source = getLocalSource(entry);
  if (!source) {
    return null;
  }
  if (!entry.skillPath) {
    return formatSourceInput(source, entry.ref);
  }
  return appendFolderAndRef(source, entry.skillPath, entry.ref);
}
