import type { GitConfig } from '../api/types.ts';
import { requiresVerifiedCommit } from '../config/schema.ts';
import { diagnostics, warn } from '../diagnostics.ts';
import { getGitHubToken } from '../lock/global.ts';
import { fetchCommitVerification } from '../sources/blob.ts';
import { getHeadMetadata, gitRemoteHost, parseGitHubRepoUrl } from '../sources/git.ts';

let cliGit: GitConfig = {};

export function setCommitPolicy(git?: GitConfig): void {
  cliGit = git ?? {};
}

export function commitPolicy(git = cliGit): GitConfig | undefined {
  return git.minimumAge || git.verifiedOnly ? git : undefined;
}

/** Return the exact SHA that passed the policy so callers can pin it. */
export async function checkCommitPolicy(
  repoDir: string,
  url: string,
  policy: GitConfig
): Promise<string> {
  const minutes = policy.minimumAge ?? 0;
  const head = await getHeadMetadata(repoDir);
  if (!head) throw diagnostics.SKILLS_COMMIT_METADATA_UNAVAILABLE();
  const commit = head.sha.slice(0, 12);
  let since = head.time;
  if (requiresVerifiedCommit(policy)) {
    const details = { commit, implicitVerification: policy.verifiedOnly === undefined };
    const repo = parseGitHubRepoUrl(url);
    const host = gitRemoteHost(url);
    if (!repo || !host) throw diagnostics.SKILLS_VERIFICATION_UNSUPPORTED(details);
    const record = await fetchCommitVerification(repo.slug, head.sha, host, getGitHubToken);
    if (!record) throw diagnostics.SKILLS_VERIFICATION_UNAVAILABLE({ commit });
    if (!record.verified) throw diagnostics.SKILLS_COMMIT_UNVERIFIED(details);
    if (!minutes) return head.sha;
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
  return head.sha;
}
