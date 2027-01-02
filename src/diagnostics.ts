import { AsyncLocalStorage } from 'node:async_hooks';
import { defineDiagnostics, Diagnostic, type InferDiagnosticCodes } from 'nostics';
import { ansiFormatter } from 'nostics/formatters/ansi';
import { sanitizeMetadata } from './skills/sanitize.ts';
import { pc } from './ui/color.ts';

const verificationHint = (implicit?: boolean) =>
  implicit ? ' git.minimumAge enables git.verifiedOnly by default.' : '';

// Empty fixes omit the fix line.
const availableSkills = (names: string[]) =>
  names.length > 0 ? ['Available skills:', ...names.map((name) => `  - ${name}`)].join('\n') : '';

/** Strict cross-shell safe allowlists for unquoted copy-paste command hints. */
const SAFE_SSH_USER = /^[A-Za-z0-9_][A-Za-z0-9._+-]*$/;
const SAFE_SSH_HOST = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SAFE_SSH_PATH = /^[A-Za-z0-9._+-][A-Za-z0-9._/+-]*$/;
const SAFE_UNQUOTED_ARG = /^[A-Za-z0-9._/][A-Za-z0-9._/:@+-]*$/;

/** `user@host:2222/path` is scp-like syntax, which has no port: Git reads `2222` as part of the path. */
const sshPortHint = (url: string) => {
  const match = url.match(/^([^@\s/:]+)@([^@\s/:[\]]+):([1-9]\d{0,4})\/([\s\S]+)$/);
  if (!match) return '';
  const [, user, host, port, path] = match;
  const portNumber = Number(port);
  if (portNumber < 1 || portNumber > 65535) return '';
  if (!SAFE_SSH_USER.test(user!) || !SAFE_SSH_HOST.test(host!) || !SAFE_SSH_PATH.test(path!)) {
    return (
      `If ${port} is an SSH port: user@host:path URLs cannot set a port, so Git used port 22. ` +
      'Use the ssh://user@host:port/path URL form.'
    );
  }
  return (
    `If ${port} is an SSH port: ${user}@${host}:path URLs cannot set a port, so Git used port 22 ` +
    `and the path "${port}/${path}". Use: npx skills add ssh://${user}@${host}:${port}/${path}`
  );
};

const editDistance = (a: string, b: string) => {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(
        prev[j]! + 1,
        row[j - 1]! + 1,
        prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
    prev = row;
  }
  return prev[b.length]!;
};

// Match closest agent ids by normalized substring or edit distance <= 2; skip if > 3 matches.
const closestAgents = (name: string, valid: string[]) => {
  const key = (id: string) => id.toLowerCase().replace(/[^a-z0-9]/g, '');
  const wanted = key(name);
  if (wanted.length <= 2) return [];
  let matches = valid.filter((id) => {
    const known = key(id);
    return known.includes(wanted) || (known.length > 2 && wanted.includes(known));
  });
  if (matches.length === 0 && wanted.length > 3) {
    matches = valid.filter((id) => editDistance(key(id), wanted) <= 2);
  }
  return matches.length <= 3 ? matches : [];
};

/** Permanent `SKILLS_*` diagnostic codes. Groups matched as a whole get separate catalogs below. */
const baseDiagnostics = defineDiagnostics({
  // `why` is the user-facing message; `fix` prints on its own line.
  codes: {
    SKILLS_INVALID_AGENTS: {
      why: (p: { invalid: string[]; valid: string[] }) => `Invalid agents: ${p.invalid.join(', ')}`,
      fix: (p: { invalid: string[]; valid: string[] }) => {
        const closest = [...new Set(p.invalid.flatMap((name) => closestAgents(name, p.valid)))];
        const hint = closest.length > 0 ? `Did you mean ${closest.join(', ')}?\n` : '';
        return `${hint}Valid agents: ${p.valid.join(', ')}`;
      },
    },
    SKILLS_OPTION_REQUIRES_VALUE: {
      why: (p: { option: string; value: string }) => `${p.option} requires ${p.value}`,
    },
    SKILLS_OPTION_TAKES_NO_VALUE: {
      why: (p: { option: string }) => `${p.option} does not take a value`,
    },
    SKILLS_UNKNOWN_OPTION: {
      why: (p: { option: string }) => `Unknown option: ${p.option}`,
    },
    SKILLS_INVALID_OPTION_VALUE: {
      why: (p: { option: string; expected: string }) => `${p.option} must be ${p.expected}`,
    },
    SKILLS_DUPLICATE_OPTION: {
      why: (p: { option: string }) => `Only one ${p.option} value can be provided`,
    },
    SKILLS_REMOVE_ALL_WITH_NAMES: {
      why: 'Cannot combine --all with specific skill names.',
      fix: (p: { example: string }) =>
        'Use `skills remove --all` to remove every skill, or omit --all to remove only the named skills.' +
        `\n   Example: skills remove ${p.example} -y`,
    },
    SKILLS_PROMPT_REQUIRES_TTY: {
      why:
        'Interactive prompt required but stdin is not a TTY. Nothing was installed. ' +
        "Use --agent <name> (or --agent '*') and -y to run non-interactively.",
    },
    SKILLS_MISSING_ARGUMENT: {
      why: (p: { name: string }) => `Missing required argument: ${p.name}`,
    },
    SKILLS_MULTIPLE_SOURCES: {
      why: (p: { received: string[] }) =>
        `Expected one source, received ${p.received.length}: ${p.received.join(', ')}`,
    },
    SKILLS_UNKNOWN_COMMAND: {
      why: (p: { command: string }) => `Unknown command: ${p.command}`,
      fix: 'Run skills --help for usage.',
    },
    SKILLS_REMOVE_GLOBALLY_TRACKED: {
      why: (p: { skills: string[] }) => `Tracked in the global lock: ${p.skills.join(', ')}`,
      fix: (p: { skills: string[] }) =>
        `Remove globally with: skills remove ${p.skills.join(' ')} -g`,
    },
    SKILLS_REMOVE_UNTRACKED_SKIPPED: {
      why: (p: { skills: string[] }) =>
        `Skipped ${p.skills.length} untracked skill(s) not recorded in the lock file: ${p.skills.join(', ')}`,
      fix: 'Remove them by name, e.g. skills remove <name>',
    },
    SKILLS_REMOVE_UNMANAGED_DIR_KEPT: {
      why: (p: { path: string }) =>
        `Kept ${p.path}: it is not an unmodified copy installed by skills`,
      fix: 'Delete it by hand if you no longer need it',
    },

    SKILLS_UNSAFE_SUBPATH: {
      why: (p: { subpath: string }) =>
        `Unsafe subpath: "${p.subpath}" contains path traversal segments. ` +
        `Subpaths must not contain ".." components.`,
    },
    SKILLS_SUBPATH_OUTSIDE_REPO: {
      why: (p: { subpath: string }) =>
        `Invalid subpath: "${p.subpath}" resolves outside the repository directory. Subpath must not contain ".." segments that escape the base path.`,
    },
    SKILLS_NO_MATCHING_SKILLS: {
      why: (p: { requested: string[] }) =>
        `No matching skills found for: ${p.requested.join(', ')}`,
      fix: (p: { available: string[] }) => availableSkills(p.available),
    },
    SKILLS_NO_VALID_SKILLS: {
      why: 'No valid skills found. Skills require a SKILL.md with name and description.',
    },
    SKILLS_MULTIPLE_SKILLS_IN_SOURCE: {
      why: (p: { names: string[] }) =>
        [
          'This source contains multiple skills. Specify exactly one skill:',
          ...p.names.map((name) => `  - ${name}`),
        ].join('\n'),
      fix: (p: { source: string; names: string[] }) => {
        const source = SAFE_UNQUOTED_ARG.test(p.source) ? p.source : '<source>';
        const first = p.names[0];
        const example = first && SAFE_UNQUOTED_ARG.test(first) ? first : '<skill>';
        return `Examples:\n  skills use ${source}@${example}\n  skills use ${source} --skill ${example}`;
      },
    },
    SKILLS_INSTALL_NAME_COLLISION: {
      why: (p: { first: string; second: string; folder: string }) =>
        `"${sanitizeMetadata(p.first)}" and "${sanitizeMetadata(p.second)}" both install to "${sanitizeMetadata(p.folder)}".`,
      fix: 'Rename one of the conflicting skills with --rename or the API rename option.',
    },
    SKILLS_RENAME_MULTIPLE_SKILLS: {
      why: (p: { count: number }) =>
        `--rename installs one skill under a new name, but ${p.count} skills were selected.`,
      fix: 'Pick one skill with --skill <name> or <source>@<skill>.',
    },
    SKILLS_AMBIGUOUS_SKILL_SELECTOR: {
      why: (p: { selector: string }) => `Skill selector "${p.selector}" matched multiple skills.`,
    },
    SKILLS_CONFLICTING_SKILL_SELECTORS: {
      why: (p: { fromSource: string; fromOption: string }) =>
        `Conflicting skill selectors: source selects "${p.fromSource}" but --skill selects "${p.fromOption}". Provide one selector.`,
    },
    SKILLS_LOCAL_PATH_NOT_FOUND: {
      why: (p: { path: string }) => `Local path does not exist: ${p.path}`,
    },
    SKILLS_WELLKNOWN_SCOPE_NOT_FOUND: {
      why: (p: { scopePath: string; rootUrl: string }) =>
        `No skills found for the scoped path '${p.scopePath}' on ${p.rootUrl}. ` +
        `Not falling back to the root skills index because that would install every skill the host publishes. ` +
        `Check the URL, or run 'skills add ${p.rootUrl}' to install from the root index.`,
    },
    SKILLS_WELLKNOWN_DIGEST_MISMATCH: {
      why: (p: { skill: string; expected: string; actual: string }) =>
        `Digest mismatch for skill '${p.skill}': expected ${p.expected}, received ${p.actual}.`,
    },
    SKILLS_WELLKNOWN_FILE_FETCH_FAILED: {
      why: (p: { skill: string; path: string; status?: number }) =>
        `Failed to download "${p.path}" for skill "${p.skill}"` +
        (p.status === undefined ? '.' : ` (HTTP ${p.status}).`) +
        ' The skill cannot be installed without all listed files.',
    },
    SKILLS_WELLKNOWN_INDEX_RATE_LIMITED: {
      why: (p: { url: string }) =>
        `Well-known skills index at ${p.url} was rate limited (HTTP 429).`,
      fix: 'Wait for the rate limit to reset, then retry.',
    },
    SKILLS_WELLKNOWN_INDEX_TOO_LARGE: {
      why: (p: { url: string; maxSize: string }) =>
        `Well-known skills index at ${p.url} is larger than the ${p.maxSize} limit.`,
      fix: 'Set wellKnown.maxIndexSize to a larger value (for example `skills config set wellKnown.maxIndexSize 8MiB`).',
    },
    SKILLS_WELLKNOWN_INDEX_NOT_FOUND: {
      why: 'No skills found at this URL. Make sure the server has a /.well-known/agent-skills/index.json or /.well-known/skills/index.json file.',
    },
    SKILLS_SKILL_SKIPPED: {
      why: (p: { path: string; reason: string }) => `⚠ Skipped ${p.path} — ${p.reason}`,
      data: (p: { path: string }) => ({ path: p.path }),
    },

    SKILLS_DOWNLOAD_HTTP_ERROR: {
      why: (p: { status: number }) => `Download failed with HTTP ${p.status}`,
    },
    SKILLS_DOWNLOAD_TOO_LARGE: {
      why: (p: { maxBytes: number }) =>
        `Download is larger than ${p.maxBytes} bytes. Set SKILLS_DOWNLOAD_MAX_BYTES to override.`,
    },
    SKILLS_DOWNLOAD_NO_BODY: {
      why: 'Download response has no body',
    },
    SKILLS_DOWNLOAD_EMPTY: {
      why: 'Downloaded URL is empty',
    },
    SKILLS_DOWNLOAD_NOT_A_SKILL: {
      why: 'Downloaded URL is not a valid SKILL.md file or supported archive',
    },
    SKILLS_DOWNLOAD_NOT_LOCKED: {
      why: (p: { url: string; skills: string[] }) =>
        `Not recording ${p.skills.join(', ')} in the lock file: ${p.url} has a query string or credentials, which may be secret`,
      fix: 'To let `skills update` fetch it again, serve it from a URL without them.',
    },

    // Internal sentinel: callers treat unreadable archives as non-archives.
    SKILLS_ARCHIVE_INVALID: {
      why: (p: { reason: string }) => p.reason,
    },
    SKILLS_ARCHIVE_MULTI_DISK_ZIP: {
      why: 'Multi-disk zip archives are not supported',
    },
    SKILLS_ARCHIVE_UNSUPPORTED_COMPRESSION: {
      why: (p: { method: number }) => `Unsupported zip compression method: ${p.method}`,
    },
    SKILLS_ARCHIVE_UNSUPPORTED_FORMAT: {
      why: 'Unsupported archive format',
    },
    SKILLS_ARCHIVE_MISSING_SKILL_MD: {
      why: 'Archive missing root SKILL.md',
    },
    SKILLS_WELLKNOWN_ARCHIVE_UNSAFE_PATH: {
      why: (p: { path: string }) => `Unsafe archive path: ${sanitizeMetadata(p.path)}`,
    },
    SKILLS_WELLKNOWN_ARCHIVE_TOO_LARGE: {
      why: 'Archive exceeds maximum unpacked size',
    },
    SKILLS_WELLKNOWN_ARCHIVE_TOO_MANY_FILES: {
      why: 'Archive contains too many files',
    },

    SKILLS_UNSAFE_SKILL_NAME: {
      why: 'Invalid skill name: potential path traversal detected',
    },
    SKILLS_CATEGORY_DIR_CONFLICT: {
      why: (p: { path: string; skills: string[] }) =>
        `Refusing to replace ${p.path}: it is a category directory with nested skills ` +
        `(${p.skills.slice(0, 8).join(', ')}${p.skills.length > 8 ? ', ...' : ''}). ` +
        'Installing would delete them.',
      fix: 'Move or rename the category directory, then install again.',
      data: (p: { path: string; skills: string[] }) => ({ path: p.path, skills: p.skills }),
    },
    SKILLS_AUDIT_FLAGGED: {
      why: (p: { skill: string; flagged: string[]; url: string }) =>
        `Security audits on skills.sh flag ${p.skill}: ${p.flagged.join(', ')}`,
      fix: (p: { url: string }) => `Review the findings before an agent uses it: ${p.url}`,
      data: (p: { skill: string; flagged: string[]; url: string }) => ({
        skill: p.skill,
        flagged: p.flagged,
        url: p.url,
      }),
    },
    SKILLS_UNVERIFIED_COMMIT_AGE: {
      why: 'git.verifiedOnly is false. The committer can backdate a commit to bypass git.minimumAge.',
      fix: 'Unset git.verifiedOnly to require GitHub verification.',
    },
    SKILLS_AUDIT_BLOCKED: {
      why: (p: { skills: string[]; url: string }) =>
        `Blocked due to critical security audit findings on skills.sh: ${p.skills.map(sanitizeMetadata).join(', ')}`,
      fix: (p: { url: string }) =>
        `Review the findings at ${p.url}. Re-run with --bypass-audit (or --yes on add/update) to proceed anyway.`,
      data: (p: { skills: string[]; url: string }) => ({
        skills: p.skills,
        url: p.url,
      }),
    },
    SKILLS_AUDIT_SKIPPED: {
      why: (p: { source: string }) =>
        `Skipped security assessments for ${p.source}: GitHub did not confirm it is public, often because of a rate limit`,
      fix: 'Set GITHUB_TOKEN or run gh auth login so GitHub can confirm it',
      data: (p: { source: string }) => ({ source: p.source }),
    },
    SKILLS_CLEANUP_OUTSIDE_TEMP_DIR: {
      why: 'Attempted to clean up directory outside of temp directory',
    },
    SKILLS_BROKEN_SYMLINK: {
      why: (p: { path: string }) => `Skipping broken symlink: ${sanitizeMetadata(p.path)}`,
      data: (p: { path: string }) => ({ path: p.path }),
    },
    SKILLS_LOCK_MISSING_SOURCE_URL: {
      why: (p: { skill: string }) =>
        `Cannot restore ${p.skill}: skills-lock.json is missing sourceUrl for this generic Git source`,
    },
    SKILLS_INVALID_LOCAL_LOCK: {
      why: (p: { path: string; reason: string }) =>
        `Invalid ${p.path}: ${p.reason}. Fix or delete the file, then retry.`,
    },
    SKILLS_INVALID_GLOBAL_LOCK: {
      why: (p: { path: string; reason: string }) =>
        `Invalid ${p.path}: ${p.reason}. Fix or delete the file, then retry.`,
    },
    SKILLS_LOCAL_LOCK_BUSY: {
      why: (p: { path: string }) =>
        `Timed out waiting for ${p.path}: another skills process is updating skills-lock.json. If none is running, delete the file, then retry.`,
    },
    SKILLS_GLOBAL_LOCK_BUSY: {
      why: (p: { path: string }) =>
        `Timed out waiting for ${p.path}: another skills process is updating the global skill lock. If none is running, delete the file, then retry.`,
    },
    SKILLS_SYMLINK_OUTSIDE_SKILL: {
      why: (p: { path: string }) =>
        `Skipping symlink that points outside the skill directory: ${sanitizeMetadata(p.path)}`,
      data: (p: { path: string }) => ({ path: p.path }),
    },

    SKILLS_SYMLINK_CYCLE: {
      why: (p: { path: string }) =>
        `Skipping symlink that creates a directory cycle: ${sanitizeMetadata(p.path)}`,
      data: (p: { path: string }) => ({ path: p.path }),
    },
    SKILLS_SUBMODULE_OTHER_HOST: {
      why: (p: { url: string }) =>
        `Skipping Git submodule on a different host than the repository: ${p.url}`,
      fix: 'Run `skills config set -g git.submodules all` if you trust this repository',
      data: (p: { url: string }) => ({ url: p.url }),
    },
    SKILLS_SUBMODULE_FETCH_FAILED: {
      why: 'Failed to initialize Git submodules; installed skills may be incomplete',
    },
    SKILLS_SKILL_MD_NOT_COPYABLE: {
      why: (p: { reason: string }) => `${p.reason}, so the installed skill would have no SKILL.md`,
      fix: 'Install from the folder that SKILL.md links to, or make SKILL.md a real file in the skill folder',
    },

    SKILLS_INVALID_PACKAGE_JSON: {
      why: (p: { path: string; reason: string }) =>
        `Cannot load ${sanitizeMetadata(p.path)}: ${sanitizeMetadata(p.reason)}`,
      fix: 'Fix package.json or reinstall the package; previously synced skills are kept until it can be read',
    },
    SKILLS_PACKAGE_SKILLS_REF_CONFLICT: {
      why: (p: { source: string }) =>
        `Cannot sync overlapping skills from "${sanitizeMetadata(p.source)}" at different refs. Use the same ref or select different skills.`,
    },
    SKILLS_PACKAGE_DEV_SKILLS_NOT_ARRAY: {
      why: 'package.json: "devSkills" must be an array',
    },
    SKILLS_PACKAGE_DEV_SKILLS_INVALID_ENTRY: {
      why: (p: { entry: string }) => `package.json: invalid "devSkills" entry ${p.entry}`,
    },
    SKILLS_PACKAGE_SKILLS_NOT_ARRAY: {
      why: 'package.json: "skills" must be an array',
    },
    SKILLS_PACKAGE_SKILLS_INVALID_ENTRY: {
      why: (p: { declarer: string; entry: string }) =>
        `${p.declarer}: invalid "skills" entry ${p.entry}`,
    },
    SKILLS_PACKAGE_SKILLS_NOT_GIT_SOURCE: {
      why: (p: { declarer: string; source: string }) =>
        `${p.declarer}: "${p.source}" is not a git source`,
    },
    SKILLS_PACKAGE_SKILLS_DUPLICATE_REF: {
      why: (p: { declarer: string; source: string }) =>
        `${p.declarer}: "${p.source}" already has a ref; remove "ref"`,
    },
    SKILLS_PACKAGE_SKILLS_REF_NOT_ALLOWED: {
      why: (p: { declarer: string; source: string }) =>
        `${p.declarer}: "ref" cannot be used with "${p.source}"`,
    },
    SKILLS_PACKAGE_SKILLS_UNRESOLVED_NPM: {
      why: (p: { declarer: string; pkg: string }) =>
        `${p.declarer}: cannot resolve "npm:${p.pkg}"; is it a dependency?`,
    },

    SKILLS_NOTION_CLI_MISSING: {
      why: 'Notion CLI (ntn) is required. Install it from:\nhttps://developers.notion.com/cli/get-started/overview\nThen run `ntn login`.',
    },
    SKILLS_NOTION_API_FAILED: {
      why: (p: { stderr: string; exitCode: number | null }) =>
        `ntn api failed${p.stderr ? `: ${p.stderr}` : ` with exit code ${p.exitCode ?? 'unknown'}`}`,
    },
    SKILLS_NOTION_API_TIMEOUT: {
      why: (p: { seconds: number }) => `ntn api timed out after ${p.seconds} seconds`,
    },
    SKILLS_NOTION_API_OUTPUT_TOO_LARGE: {
      why: 'ntn api output exceeded 10 MiB',
    },
    SKILLS_NOTION_CLI_START_FAILED: {
      why: (p: { detail: string }) => `Unable to start ntn: ${p.detail}`,
    },
    SKILLS_NOTION_RESPONSE_MISSING_FIELD: {
      why: (p: { response: 'response' | 'list response'; field: string }) =>
        `Notion Agent Plugins ${p.response} is missing ${p.field}`,
    },
    SKILLS_NOTION_RESPONSE_INVALID_FIELD: {
      why: (p: { response: 'response' | 'list response'; field: string }) =>
        `Notion Agent Plugins ${p.response} has an invalid ${p.field}`,
    },
    SKILLS_NOTION_INVALID_PACK: {
      why: 'Notion Agent Plugins response contains an invalid pack',
    },
    SKILLS_NOTION_INVALID_LIST_RESPONSE: {
      why: 'Notion Agent Plugins list response is invalid',
    },
    SKILLS_NOTION_INVALID_DIRECTORY_RESPONSE: {
      why: (p: { label: string }) => `Notion ${p.label} directory response is invalid`,
    },
    SKILLS_NOTION_INVALID_JSON: {
      why: (p: { label: string }) => `ntn returned invalid JSON for ${p.label}`,
    },
    SKILLS_NOTION_INVALID_CURSOR: {
      why: 'Notion Agent Plugins pagination returned an invalid cursor',
    },
    SKILLS_NOTION_NO_PACKS: {
      why: 'Notion returned no packs for the authenticated workspace',
    },
    SKILLS_NOTION_NO_MATCHING_PACKS: {
      why: (p: { requested: string[] }) =>
        `No matching Notion packs found for: ${p.requested.join(', ')}`,
    },
    SKILLS_NOTION_PACK_CHANGED: {
      why: (p: { pack: string }) =>
        `Notion pack ${JSON.stringify(p.pack)} changed while preparing installation`,
    },
    SKILLS_NOTION_PACK_PREPARE_FAILED: {
      why: (p: { pack: string; detail: string }) =>
        `Failed to prepare Notion pack ${JSON.stringify(p.pack)}: ${p.detail}`,
    },
    SKILLS_NOTION_PACK_NO_SKILLS: {
      why: 'pack contains no valid skills',
    },

    SKILLS_USE_AGENT_UNSUPPORTED: {
      why: (p: { agent: string }) => `Running ${p.agent} is not supported yet.`,
      fix: (p: { supported: string[] }) =>
        `Supported agents for skills use --agent: ${p.supported.join(', ')}`,
    },
    SKILLS_USE_AGENT_COMMAND_NOT_FOUND: {
      why: (p: { agent: string; command: string }) =>
        `Could not launch ${p.agent}: command not found: ${p.command}`,
    },
    SKILLS_USE_AGENT_WILDCARD: {
      why: "skills use --agent does not support '*'; specify exactly one agent.",
    },
    SKILLS_USE_MULTIPLE_AGENTS: {
      why: 'skills use --agent accepts exactly one agent.',
    },
    SKILLS_USE_NO_MATCHING_SKILL: {
      why: (p: { selector: string }) => `No matching skill found for: ${p.selector}`,
      fix: (p: { available: string[] }) => availableSkills(p.available),
    },

    // Programmatic API (src/api).
    SKILLS_SEARCH_FAILED: {
      why: (p: { detail: string }) => `Could not search for skills: ${p.detail}`,
    },
    SKILLS_SOURCE_FETCH_FAILED: {
      why: (p: { source: string; detail: string }) => `Could not fetch ${p.source}: ${p.detail}`,
    },
    SKILLS_SOURCE_DISPOSED: {
      why: 'This source was already disposed. Resolve it again with resolveSource().',
    },
    SKILLS_DUPLICATE_SKILL_NAME: {
      why: (p: { skills: string[] }) =>
        ['Several folders declare the same skill name:', ...p.skills.map((s) => `  - ${s}`)].join(
          '\n'
        ),
      fix: "Select another skill, or install with duplicates: 'first'.",
    },
    SKILLS_SKILL_CONTAINS_SYMLINKS: {
      why: (p: { links: string[] }) =>
        ['Skills contain symlinks:', ...p.links.map((link) => `  - ${link}`)].join('\n'),
      fix: "Remove the symlinks from the source, or install with symlinks: 'follow'.",
    },
    SKILLS_AGENT_NOT_ALLOWED: {
      why: (p: { agents: string[] }) => `Not allowed by config.agents: ${p.agents.join(', ')}`,
    },
    SKILLS_NO_TARGET_AGENTS: {
      why: 'No allowed agents to target.',
      fix: 'Name agents that config.agents allows, or widen config.agents.include.',
    },
    SKILLS_GLOBAL_INSTALL_UNSUPPORTED: {
      why: (p: { agent: string }) => `${p.agent} does not support global skill installation`,
    },
    SKILLS_INSTALL_FAILED: {
      why: (p: { skill: string; agent: string; detail: string }) =>
        `Failed to install ${p.skill} for ${p.agent}: ${p.detail}`,
    },
    SKILLS_REMOVE_FAILED: {
      why: (p: { skill: string; detail: string }) => `Failed to remove ${p.skill}: ${p.detail}`,
    },
    SKILLS_LOCK_WRITE_FAILED: {
      why: (p: { detail: string }) =>
        `Skills were installed but the lock file could not be updated: ${p.detail}`,
    },

    SKILLS_PROVIDER_ALREADY_REGISTERED: {
      why: (p: { id: string }) => `Provider with id "${p.id}" already registered`,
    },
  },
});

export const commitPolicyDiagnostics = defineDiagnostics({
  codes: {
    SKILLS_COMMIT_METADATA_UNAVAILABLE: {
      why: 'Could not read the checked-out Git commit and its date.',
    },
    SKILLS_VERIFICATION_UNSUPPORTED: {
      why: (p: { commit: string; implicitVerification?: boolean }) =>
        `Cannot verify ${p.commit} on this Git host.${verificationHint(p.implicitVerification)}`,
      fix: 'Use a GitHub source or configure GH_HOST for GitHub Enterprise.',
    },
    SKILLS_VERIFICATION_UNAVAILABLE: {
      why: (p: { commit: string }) =>
        `Could not obtain the required GitHub verification data for ${p.commit}.`,
      fix: 'Check GitHub access and rate limits, then retry.',
    },
    SKILLS_COMMIT_UNVERIFIED: {
      why: (p: { commit: string; implicitVerification?: boolean }) =>
        `GitHub has not verified the signature on ${p.commit}.${verificationHint(p.implicitVerification)}`,
      fix: 'Pin a GitHub-verified commit or check your policy with `skills config get git.verifiedOnly`.',
    },
    SKILLS_COMMIT_AGE_BLOCKED: {
      why: (p: { commit: string; minutes: number; eligible?: string }) =>
        `Commit ${p.commit} requires a wait of ${p.minutes} minutes.${p.eligible ? ` Eligible at ${p.eligible}.` : ''}`,
      fix: 'Wait or pin an older eligible commit.',
    },
  },
});

/** Git clone failures. Raised by `git.ts`, matched as a group with `.is()`. */
export const gitCloneDiagnostics = defineDiagnostics({
  codes: {
    SKILLS_UNSUPPORTED_GIT_TRANSPORT: {
      why: (p: { transport: string }) => `Unsupported Git transport: ${p.transport}`,
    },
    SKILLS_GIT_CLONE_TIMEOUT: {
      why: (p: { seconds: number }) =>
        `Clone timed out after ${p.seconds}s. Common causes:\n` +
        `  - Large repository: raise the timeout with SKILLS_CLONE_TIMEOUT_MS=600000 (10m)\n` +
        `  - Slow network: retry, or clone manually and pass the local path to 'skills add'\n` +
        `  - Private repo without credentials: ensure auth is configured\n` +
        `      - For SSH: ssh-add -l (to check loaded keys)\n` +
        `      - For HTTPS: gh auth status (if using GitHub CLI)`,
    },
    SKILLS_GIT_AUTH_FAILED: {
      why: (p: { url: string; sshUrl?: string; host: string }) => {
        const safeHost = SAFE_SSH_HOST.test(p.host) ? p.host : null;
        const safeSshUrl = p.sshUrl && SAFE_UNQUOTED_ARG.test(p.sshUrl) ? p.sshUrl : null;
        const lines = [
          `Could not access ${p.url}.`,
          '  - Check the repository URL. The repository may have been renamed or deleted.',
          '  - For private repos, ensure you have access',
        ];
        if (p.sshUrl) {
          if (safeSshUrl) lines.push(`  - Retry with SSH: npx skills add ${safeSshUrl}`);
          if (safeHost) {
            lines.push(
              `  - Check access with: gh auth status -h ${safeHost} or ssh -T git@${safeHost}`
            );
          }
        } else {
          lines.push(
            safeHost
              ? `  - For SSH: Check your keys with 'ssh -T git@${safeHost}'`
              : '  - For SSH: Check your SSH keys'
          );
          lines.push(
            safeHost === 'github.com'
              ? "  - For HTTPS: Run 'gh auth login' or configure git credentials"
              : safeHost
                ? `  - For HTTPS: Configure git credentials for ${safeHost}`
                : '  - For HTTPS: Configure git credentials'
          );
        }
        return lines.join('\n');
      },
      fix: (p: { url: string }) => sshPortHint(p.url),
    },
    SKILLS_GIT_SAML_SSO_BLOCKED: {
      why: (p: { url: string; sshUrl: string; host: string }) => {
        const safeSshUrl = SAFE_UNQUOTED_ARG.test(p.sshUrl) ? p.sshUrl : null;
        const safeHost = SAFE_SSH_HOST.test(p.host) ? p.host : null;
        return [
          `GitHub blocked HTTPS access to ${p.url} because the organization enforces SAML SSO.`,
          '  skills tried your existing git credentials and available fallbacks, but none succeeded.',
          "  - Re-authorize your GitHub credentials/app for that org's SSO policy",
          ...(safeSshUrl ? [`  - Or rerun with SSH: npx skills add ${safeSshUrl}`] : []),
          ...(safeHost
            ? [`  - Verify access with: gh auth status -h ${safeHost} or ssh -T git@${safeHost}`]
            : []),
        ].join('\n');
      },
    },
    SKILLS_GIT_CLONE_FAILED: {
      why: (p: { url: string; detail: string }) =>
        /^(?:Error: )?spawn git ENOENT(?:\r?\n|$)/.test(p.detail)
          ? `Failed to clone ${p.url}: Git was not found.\n` +
            'Install Git or add it to your PATH, then run `git --version` to verify.'
          : `Failed to clone ${p.url}: ${p.detail}`,
      fix: (p: { url: string }) => sshPortHint(p.url),
    },
  },
});

/** Readable archives whose contents fail validation. */
export const rejectedArchiveDiagnostics = defineDiagnostics({
  codes: {
    SKILLS_ARCHIVE_UNSAFE_PATH: {
      why: (p: { path: string }) => `Archive contains unsafe path: ${sanitizeMetadata(p.path)}`,
    },
    SKILLS_ARCHIVE_ENCRYPTED_ENTRY: {
      why: 'Encrypted zip entries are not supported',
    },
    SKILLS_ARCHIVE_LINK_ENTRY: {
      why: 'Archive links are not supported',
    },
    SKILLS_ARCHIVE_TOO_MANY_FILES: {
      why: (p: { count: number; max: number; overrideEnv?: string }) =>
        `Archive contains too many files (${p.count}). Maximum is ${p.max}.` +
        (p.overrideEnv ? ` Set ${p.overrideEnv} to override.` : ''),
    },
    SKILLS_ARCHIVE_TOO_LARGE: {
      why: (p: { maxBytes: number; overrideEnv?: string }) =>
        `Archive extracts to more than ${p.maxBytes} bytes.` +
        (p.overrideEnv ? ` Set ${p.overrideEnv} to override.` : ''),
    },
  },
});

export const configDiagnostics = defineDiagnostics({
  codes: {
    SKILLS_CONFIG_PARSE_ERROR: {
      why: (p: { path: string; line?: number; col?: number; detail: string }) => {
        const loc =
          p.line !== undefined ? `:${p.line}${p.col !== undefined ? `:${p.col}` : ''}` : '';
        return `Invalid YAML in ${p.path}${loc}: ${p.detail}`;
      },
      fix: 'Fix the YAML syntax error or run `skills config validate` to inspect the file.',
    },
    SKILLS_CONFIG_UNKNOWN_KEY: {
      why: (p: { path: string; key: string; valid?: string[] }) =>
        `Unknown config key "${p.key}" in ${p.path} (ignored)`,
      fix: (p: { path: string; key: string; valid?: string[] }) => {
        if (!p.valid?.length) return '';
        const closest = closestAgents(p.key, p.valid);
        return closest.length > 0 ? `Did you mean ${closest.join(', ')}?` : '';
      },
    },
    SKILLS_CONFIG_LOCAL_KEY_IGNORED: {
      why: (p: { path: string; key: string }) =>
        `Config key "${p.key}" in ${p.path} is global-only and was ignored`,
      fix: (p: { path: string; key: string }) =>
        `Set it in your global config instead: skills config set -g ${p.key} <value>`,
    },
    SKILLS_CONFIG_INVALID_VALUE: {
      why: (p: { path: string; key: string; expected: string }) =>
        `Invalid value for "${p.key}" in ${p.path}: expected ${p.expected} (ignored)`,
    },
    SKILLS_CONFIG_INVALID_AGENTS: {
      why: (p: { path: string; key: string; invalid: string[]; valid: string[] }) =>
        `Unknown agent(s) in "${p.key}" (${p.path}): ${p.invalid.join(', ')} (ignored)`,
      fix: (p: { path: string; key: string; invalid: string[]; valid: string[] }) => {
        const closest = [...new Set(p.invalid.flatMap((name) => closestAgents(name, p.valid)))];
        const hint = closest.length > 0 ? `Did you mean ${closest.join(', ')}?\n` : '';
        return `${hint}Valid agents: ${p.valid.join(', ')}`;
      },
    },
    SKILLS_CONFIG_DUPLICATE_FILE: {
      why: (p: { path: string; ignoredPath: string }) =>
        `Found both ${p.path} and ${p.ignoredPath}; using ${p.path}`,
      fix: (p: { path: string; ignoredPath: string }) =>
        `Remove ${p.ignoredPath} so only one config file exists in that directory.`,
    },
    SKILLS_CONFIG_KEY_GLOBAL_ONLY: {
      why: (p: { key: string }) => `"${p.key}" can only be set in global config`,
      fix: (p: { key: string }) => `Run with --global (-g): skills config set -g ${p.key} <value>`,
    },
    SKILLS_CONFIG_UNKNOWN_SET_KEY: {
      why: (p: { key: string; valid: string[] }) => `Unknown config key: ${p.key}`,
      fix: (p: { key: string; valid: string[] }) => {
        const closest = closestAgents(p.key, p.valid);
        const hint = closest.length > 0 ? `Did you mean ${closest.join(', ')}?\n` : '';
        return `${hint}Valid keys: ${p.valid.join(', ')}`;
      },
    },
    SKILLS_CONFIG_FILE_EXISTS: {
      why: (p: { path: string }) => `Config file already exists: ${p.path}`,
      fix: 'Edit it with `skills config edit` or pass `--force` to overwrite.',
    },
    SKILLS_CONFIG_LOCK_BUSY: {
      why: (p: { path: string }) =>
        `Timed out waiting for ${p.path}: another skills process is updating the config file. If none is running, delete the file, then retry.`,
    },
  },
});

type Catalog = { is: (error: unknown) => boolean };
type GuardOf<R> = R extends { is: (error: unknown) => error is infer D } ? D : never;
type CodesOf<R> = R extends unknown ? Omit<R, 'is'> : never;
type UnionToIntersection<U> = (U extends unknown ? (u: U) => void : never) extends (
  i: infer I
) => void
  ? I
  : never;

function mergeCatalogs<const R extends readonly Catalog[]>(
  ...catalogs: R
): UnionToIntersection<CodesOf<R[number]>> & {
  is: (error: unknown) => error is GuardOf<R[number]>;
} {
  // Keep `is` non-enumerable so `Object.keys(diagnostics)` lists codes only.
  return Object.defineProperty(Object.assign({}, ...catalogs), 'is', {
    value: (error: unknown) => catalogs.some((catalog) => catalog.is(error)),
  });
}

/** Merged catalog of all user-facing error and warning diagnostics. */
export const diagnostics = mergeCatalogs(
  baseDiagnostics,
  commitPolicyDiagnostics,
  gitCloneDiagnostics,
  rejectedArchiveDiagnostics,
  configDiagnostics
);

export type DiagnosticCode = InferDiagnosticCodes<typeof diagnostics>;

const formatDiagnostic = ansiFormatter(pc);

export function formatError(error: unknown): string {
  if (error instanceof Diagnostic) return formatDiagnostic(error);
  return error instanceof Error ? error.message : String(error);
}

/** @deprecated Use `diagnostics.SKILLS_X.is(error)` or `diagnostics.is(error)`. */
export function isDiagnostic(error: unknown, ...codes: DiagnosticCode[]): error is Diagnostic {
  return diagnostics.is(error) && codes.includes(error.code);
}

type WarningHandler = (warning: Diagnostic<unknown>) => void;

const handlers = new AsyncLocalStorage<WarningHandler>();

/** Emit a warning to the active `withWarnings()` handler, or `console.warn` in the CLI. */
export function warn(warning: Diagnostic<unknown>): void {
  const handler = handlers.getStore();
  if (handler) handler(warning);
  else console.warn(formatError(warning));
}

/** Route `warn()` calls inside `fn` to `handler` (or discard when omitted). */
export function withWarnings<T>(handler: WarningHandler | undefined, fn: () => T): T {
  return handlers.run(handler ?? (() => {}), fn);
}
