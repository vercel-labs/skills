import type { GitConfig } from '../api/types.ts';
import { diagnostics, warn } from '../diagnostics.ts';
import { getGitHubToken } from '../lock/global.ts';
import { fetchCommitVerification } from '../sources/blob.ts';
import { getHeadMetadata, gitRemoteHost, parseGitHubRepoUrl } from '../sources/git.ts';

interface CommitPolicy {
  minutes: number;
  verifiedOnly: boolean;
}

let cliGit: GitConfig = {};

export function setCommitPolicy(git?: GitConfig): void {
  cliGit = git ?? {};
}

/** An explicit false opts into the weaker, committer-controlled clock. */
export function commitPolicy(git = cliGit): CommitPolicy | undefined {
  const minutes = git.minimumAge ?? 0;
  const verifiedOnly = git.verifiedOnly ?? minutes > 0;
  return minutes || verifiedOnly ? { minutes, verifiedOnly } : undefined;
}

export async function checkCommitPolicy(
  repoDir: string,
  url: string,
  policy: CommitPolicy
): Promise<void> {
  const { minutes, verifiedOnly } = policy;
  const head = await getHeadMetadata(repoDir);
  if (!head) throw diagnostics.SKILLS_COMMIT_METADATA_UNAVAILABLE();
  const commit = head.sha.slice(0, 12);
  let since = head.time;
  if (verifiedOnly) {
    const repo = parseGitHubRepoUrl(url);
    const host = gitRemoteHost(url);
    if (!repo || !host) throw diagnostics.SKILLS_VERIFICATION_UNSUPPORTED({ commit });
    const record = await fetchCommitVerification(repo.slug, head.sha, host, getGitHubToken);
    if (!record) throw diagnostics.SKILLS_VERIFICATION_UNAVAILABLE({ commit });
    if (!record.verified) throw diagnostics.SKILLS_COMMIT_UNVERIFIED({ commit });
    if (!minutes) return;
    if (!Number.isFinite(record.time))
      throw diagnostics.SKILLS_VERIFICATION_UNAVAILABLE({ commit });
    // A newly verified, backdated commit must still wait the full interval.
    since = Math.max(since, record.time);
  } else {
    warn(diagnostics.SKILLS_UNVERIFIED_COMMIT_AGE());
  }

  const eligible = new Date(since + minutes * 60_000);
  if (!(eligible.getTime() <= Date.now())) {
    throw diagnostics.SKILLS_COMMIT_AGE_BLOCKED({
      commit,
      minutes,
      eligible: Number.isFinite(eligible.getTime()) ? eligible.toISOString() : undefined,
    });
  }
}
