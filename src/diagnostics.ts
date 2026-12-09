import { AsyncLocalStorage } from 'node:async_hooks';
import { defineDiagnostics, Diagnostic, type InferDiagnosticCodes } from 'nostics';
import { ansiFormatter } from 'nostics/formatters/ansi';
import { pc } from './ui/color.ts';

// An empty fix is omitted from the output.
function formatAvailableSkills(names: string[]): string {
  return names.length > 0
    ? ['Available skills:', ...names.map((name) => `  - ${name}`)].join('\n')
    : '';
}

function editDistance(a: string, b: string): number {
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
}

// Agent ids an unknown name most likely stands for: one contains the other once
// case and separators are ignored (claude -> claude-code, cursor-cli -> cursor),
// or else a typo of at most two edits (cursr -> cursor).
// A name that matches more than three ids is too vague to suggest from.
function closestAgents(name: string, valid: string[]): string[] {
  const normalizeId = (id: string) => id.toLowerCase().replace(/[^a-z0-9]/g, '');
  const wanted = normalizeId(name);
  if (wanted.length <= 2) return [];

  let matches = valid.filter((id) => {
    const known = normalizeId(id);
    return known.includes(wanted) || (known.length > 2 && wanted.includes(known));
  });
  if (matches.length === 0 && wanted.length > 3) {
    matches = valid.filter((id) => editDistance(normalizeId(id), wanted) <= 2);
  }
  return matches.length <= 3 ? matches : [];
}

function formatDidYouMean(candidates: string[]): string {
  return candidates.length > 0 ? `Did you mean ${candidates.join(', ')}?\n` : '';
}

function formatValidAgentsFix(invalid: string[], valid: string[]): string {
  const suggestions = [...new Set(invalid.flatMap((name) => closestAgents(name, valid)))];
  return `${formatDidYouMean(suggestions)}Valid agents: ${valid.join(', ')}`;
}

const pathData = (p: { path: string }) => ({ path: p.path });
const availableSkillsFix = (p: { available: string[] }) => formatAvailableSkills(p.available);

type MessageTemplate = string | ((p: any) => string);
type CodeDefinitionInput =
  | MessageTemplate
  | readonly [MessageTemplate, MessageTemplate]
  | {
      readonly why: MessageTemplate;
      readonly fix?: MessageTemplate;
      readonly data?: (p: any) => any;
    };
type NormalizedCodeDefinition<V> = V extends readonly [infer Why, infer Fix]
  ? { readonly why: Why; readonly fix: Fix }
  : V extends { readonly why: unknown }
    ? V
    : { readonly why: V };

function defineDiagnosticCodes<const T extends Record<string, CodeDefinitionInput>>(codeMap: T) {
  return Object.fromEntries(
    Object.entries(codeMap).map(([code, entry]) => [
      code,
      Array.isArray(entry)
        ? { why: entry[0], fix: entry[1] }
        : typeof entry === 'object' && entry !== null && 'why' in entry
          ? entry
          : { why: entry },
    ])
  ) as { readonly [K in keyof T]: NormalizedCodeDefinition<T[K]> };
}

/**
 * Codes are `SKILLS_<WHAT_WENT_WRONG>` and permanent: never rename or reuse
 * one. Entries are grouped by area: command line, sources and skill selection,
 * download, archive, install, package.json "skills" field, Notion, `skills use`,
 * and internal. Groups that callers match as a whole get their own catalog
 * below so `catalog.is(error)` checks the group.
 */
const baseCodes = defineDiagnosticCodes({
  SKILLS_INVALID_AGENTS: [
    (p: { invalid: string[]; valid: string[] }) => `Invalid agents: ${p.invalid.join(', ')}`,
    (p: { invalid: string[]; valid: string[] }) => formatValidAgentsFix(p.invalid, p.valid),
  ],
  SKILLS_OPTION_REQUIRES_VALUE: (p: { option: string; value: string }) =>
    `${p.option} requires ${p.value}`,
  SKILLS_OPTION_TAKES_NO_VALUE: (p: { option: string }) => `${p.option} does not take a value`,
  SKILLS_UNKNOWN_OPTION: (p: { option: string }) => `Unknown option: ${p.option}`,
  SKILLS_INVALID_OPTION_VALUE: (p: { option: string; expected: string }) =>
    `${p.option} must be ${p.expected}`,
  SKILLS_DUPLICATE_OPTION: (p: { option: string }) => `Only one ${p.option} value can be provided`,
  SKILLS_REMOVE_ALL_WITH_NAMES: [
    'Cannot combine --all with specific skill names.',
    (p: { example: string }) =>
      `Use \`skills remove --all\` to remove every skill, or omit --all to remove only the named skills.\n   Example: skills remove ${p.example} -y`,
  ],
  SKILLS_PROMPT_REQUIRES_TTY: {
    why:
      'Interactive prompt required but stdin is not a TTY. Nothing was installed. ' +
      "Use --agent <name> (or --agent '*') and -y to run non-interactively.",
  },
  SKILLS_MISSING_ARGUMENT: (p: { name: string }) => `Missing required argument: ${p.name}`,
  SKILLS_MULTIPLE_SOURCES: (p: { received: string[] }) =>
    `Expected one source, received ${p.received.length}: ${p.received.join(', ')}`,
  SKILLS_UNKNOWN_COMMAND: [
    (p: { command: string }) => `Unknown command: ${p.command}`,
    'Run skills --help for usage.',
  ],
  SKILLS_REMOVE_GLOBALLY_TRACKED: [
    (p: { skills: string[] }) => `Tracked in the global lock: ${p.skills.join(', ')}`,
    (p: { skills: string[] }) => `Remove globally with: skills remove ${p.skills.join(' ')} -g`,
  ],
  SKILLS_REMOVE_UNTRACKED_SKIPPED: [
    (p: { skills: string[] }) =>
      `Skipped ${p.skills.length} untracked skill(s) not recorded in the lock file: ${p.skills.join(', ')}`,
    'Remove them by name, e.g. skills remove <name>',
  ],
  SKILLS_REMOVE_UNMANAGED_DIR_KEPT: [
    (p: { path: string }) => `Kept ${p.path}: it is not an unmodified copy installed by skills`,
    'Delete it by hand if you no longer need it',
  ],
  SKILLS_UNSAFE_SUBPATH: (p: { subpath: string }) =>
    `Unsafe subpath: "${p.subpath}" contains path traversal segments. Subpaths must not contain ".." components.`,
  SKILLS_SUBPATH_OUTSIDE_REPO: (p: { subpath: string }) =>
    `Invalid subpath: "${p.subpath}" resolves outside the repository directory. Subpath must not contain ".." segments that escape the base path.`,
  SKILLS_NO_MATCHING_SKILLS: [
    (p: { requested: string[] }) => `No matching skills found for: ${p.requested.join(', ')}`,
    availableSkillsFix,
  ],
  SKILLS_NO_VALID_SKILLS:
    'No valid skills found. Skills require a SKILL.md with name and description.',
  SKILLS_MULTIPLE_SKILLS_IN_SOURCE: [
    (p: { names: string[] }) =>
      [
        'This source contains multiple skills. Specify exactly one skill:',
        ...p.names.map((name) => `  - ${name}`),
      ].join('\n'),
    (p: { source: string; names: string[] }) =>
      `Examples:\n  skills use ${p.source}@${p.names[0] ?? '<skill>'}\n  skills use ${p.source} --skill ${p.names[0] ?? '<skill>'}`,
  ],
  SKILLS_RENAME_MULTIPLE_SKILLS: [
    (p: { count: number }) =>
      `--rename installs one skill under a new name, but ${p.count} skills were selected.`,
    'Pick one skill with --skill <name> or <source>@<skill>.',
  ],
  SKILLS_AMBIGUOUS_SKILL_SELECTOR: (p: { selector: string }) =>
    `Skill selector "${p.selector}" matched multiple skills.`,
  SKILLS_CONFLICTING_SKILL_SELECTORS: (p: { fromSource: string; fromOption: string }) =>
    `Conflicting skill selectors: source selects "${p.fromSource}" but --skill selects "${p.fromOption}". Provide one selector.`,
  SKILLS_LOCAL_PATH_NOT_FOUND: (p: { path: string }) => `Local path does not exist: ${p.path}`,
  SKILLS_WELLKNOWN_SCOPE_NOT_FOUND: (p: { scopePath: string; rootUrl: string }) =>
    `No skills found for the scoped path '${p.scopePath}' on ${p.rootUrl}. Not falling back to the root skills index because that would install every skill the host publishes. Check the URL, or run 'skills add ${p.rootUrl}' to install from the root index.`,
  SKILLS_WELLKNOWN_DIGEST_MISMATCH: (p: { skill: string; expected: string; actual: string }) =>
    `Digest mismatch for skill '${p.skill}': expected ${p.expected}, received ${p.actual}.`,
  SKILLS_WELLKNOWN_FILE_FETCH_FAILED: (p: { skill: string; path: string; status?: number }) =>
    `Failed to download "${p.path}" for skill "${p.skill}"${p.status === undefined ? '.' : ` (HTTP ${p.status}).`} The skill cannot be installed without all listed files.`,
  SKILLS_WELLKNOWN_INDEX_RATE_LIMITED: [
    (p: { url: string }) => `Well-known skills index at ${p.url} was rate limited (HTTP 429).`,
    'Wait for the rate limit to reset, then retry.',
  ],
  SKILLS_WELLKNOWN_INDEX_NOT_FOUND:
    'No skills found at this URL. Make sure the server has a /.well-known/agent-skills/index.json or /.well-known/skills/index.json file.',
  SKILLS_SKILL_SKIPPED: {
    why: (p: { path: string; reason: string }) => `⚠ Skipped ${p.path} — ${p.reason}`,
    data: pathData,
  },
  SKILLS_DOWNLOAD_HTTP_ERROR: (p: { status: number }) => `Download failed with HTTP ${p.status}`,
  SKILLS_DOWNLOAD_TOO_LARGE: (p: { maxBytes: number }) =>
    `Download is larger than ${p.maxBytes} bytes. Set SKILLS_DOWNLOAD_MAX_BYTES to override.`,
  SKILLS_DOWNLOAD_NO_BODY: 'Download response has no body',
  SKILLS_DOWNLOAD_EMPTY: 'Downloaded URL is empty',
  SKILLS_DOWNLOAD_NOT_A_SKILL: 'Downloaded URL is not a valid SKILL.md file or supported archive',
  SKILLS_DOWNLOAD_NOT_LOCKED: [
    (p: { url: string; skills: string[] }) =>
      `Not recording ${p.skills.join(', ')} in the lock file: ${p.url} has a query string or credentials, which may be secret`,
    'To let `skills update` fetch it again, serve it from a URL without them.',
  ],
  SKILLS_ARCHIVE_INVALID: (p: { reason: string }) => p.reason,
  SKILLS_ARCHIVE_MULTI_DISK_ZIP: 'Multi-disk zip archives are not supported',
  SKILLS_ARCHIVE_UNSUPPORTED_COMPRESSION: (p: { method: number }) =>
    `Unsupported zip compression method: ${p.method}`,
  SKILLS_ARCHIVE_UNSUPPORTED_FORMAT: 'Unsupported archive format',
  SKILLS_ARCHIVE_MISSING_SKILL_MD: 'Archive missing root SKILL.md',
  SKILLS_WELLKNOWN_ARCHIVE_UNSAFE_PATH: (p: { path: string }) => `Unsafe archive path: ${p.path}`,
  SKILLS_WELLKNOWN_ARCHIVE_TOO_LARGE: 'Archive exceeds maximum unpacked size',
  SKILLS_WELLKNOWN_ARCHIVE_TOO_MANY_FILES: 'Archive contains too many files',
  SKILLS_UNSAFE_SKILL_NAME: 'Invalid skill name: potential path traversal detected',
  SKILLS_CATEGORY_DIR_CONFLICT: {
    why: (p: { path: string; skills: string[] }) =>
      `Refusing to replace ${p.path}: it is a category directory with nested skills (${p.skills.slice(0, 8).join(', ')}${p.skills.length > 8 ? ', ...' : ''}). Installing would delete them.`,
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
  SKILLS_CLEANUP_OUTSIDE_TEMP_DIR: 'Attempted to clean up directory outside of temp directory',
  SKILLS_BROKEN_SYMLINK: {
    why: (p: { path: string }) => `Skipping broken symlink: ${p.path}`,
    data: pathData,
  },
  SKILLS_LOCK_MISSING_SOURCE_URL: (p: { skill: string }) =>
    `Cannot restore ${p.skill}: skills-lock.json is missing sourceUrl for this generic Git source`,
  SKILLS_INVALID_LOCAL_LOCK: (p: { path: string; reason: string }) =>
    `Invalid ${p.path}: ${p.reason}. Fix or delete the file, then retry.`,
  SKILLS_INVALID_GLOBAL_LOCK: (p: { path: string; reason: string }) =>
    `Invalid ${p.path}: ${p.reason}. Fix or delete the file, then retry.`,
  SKILLS_LOCAL_LOCK_BUSY: (p: { path: string }) =>
    `Timed out waiting for ${p.path}: another skills process is updating skills-lock.json. If none is running, delete the file, then retry.`,
  SKILLS_GLOBAL_LOCK_BUSY: (p: { path: string }) =>
    `Timed out waiting for ${p.path}: another skills process is updating the global skill lock. If none is running, delete the file, then retry.`,
  SKILLS_SYMLINK_OUTSIDE_SKILL: {
    why: (p: { path: string }) =>
      `Skipping symlink that points outside the skill directory: ${p.path}`,
    data: pathData,
  },
  SKILLS_SYMLINK_CYCLE: {
    why: (p: { path: string }) => `Skipping symlink that creates a directory cycle: ${p.path}`,
    data: pathData,
  },
  SKILLS_SKILL_MD_NOT_COPYABLE: [
    (p: { reason: string }) => `${p.reason}, so the installed skill would have no SKILL.md`,
    'Install from the folder that SKILL.md links to, or make SKILL.md a real file in the skill folder',
  ],
  SKILLS_PACKAGE_SKILLS_NOT_ARRAY: 'package.json: "skills" must be an array',
  SKILLS_PACKAGE_SKILLS_INVALID_ENTRY: (p: { declarer: string; entry: string }) =>
    `${p.declarer}: invalid "skills" entry ${p.entry}`,
  SKILLS_PACKAGE_SKILLS_NOT_GIT_SOURCE: (p: { declarer: string; source: string }) =>
    `${p.declarer}: "${p.source}" is not a git source`,
  SKILLS_PACKAGE_SKILLS_DUPLICATE_REF: (p: { declarer: string; source: string }) =>
    `${p.declarer}: "${p.source}" already has a ref; remove "ref"`,
  SKILLS_PACKAGE_SKILLS_REF_NOT_ALLOWED: (p: { declarer: string; source: string }) =>
    `${p.declarer}: "ref" cannot be used with "${p.source}"`,
  SKILLS_PACKAGE_SKILLS_UNRESOLVED_NPM: (p: { declarer: string; pkg: string }) =>
    `${p.declarer}: cannot resolve "npm:${p.pkg}"; is it a dependency?`,
  SKILLS_NOTION_CLI_MISSING:
    'Notion CLI (ntn) is required. Install it from:\nhttps://developers.notion.com/cli/get-started/overview\nThen run `ntn login`.',
  SKILLS_NOTION_API_FAILED: (p: { stderr: string; exitCode: number | null }) =>
    `ntn api failed${p.stderr ? `: ${p.stderr}` : ` with exit code ${p.exitCode ?? 'unknown'}`}`,
  SKILLS_NOTION_API_TIMEOUT: (p: { seconds: number }) =>
    `ntn api timed out after ${p.seconds} seconds`,
  SKILLS_NOTION_API_OUTPUT_TOO_LARGE: 'ntn api output exceeded 10 MiB',
  SKILLS_NOTION_CLI_START_FAILED: (p: { detail: string }) => `Unable to start ntn: ${p.detail}`,
  SKILLS_NOTION_RESPONSE_MISSING_FIELD: (p: {
    response: 'response' | 'list response';
    field: string;
  }) => `Notion Agent Plugins ${p.response} is missing ${p.field}`,
  SKILLS_NOTION_RESPONSE_INVALID_FIELD: (p: {
    response: 'response' | 'list response';
    field: string;
  }) => `Notion Agent Plugins ${p.response} has an invalid ${p.field}`,
  SKILLS_NOTION_INVALID_PACK: 'Notion Agent Plugins response contains an invalid pack',
  SKILLS_NOTION_INVALID_LIST_RESPONSE: 'Notion Agent Plugins list response is invalid',
  SKILLS_NOTION_INVALID_DIRECTORY_RESPONSE: (p: { label: string }) =>
    `Notion ${p.label} directory response is invalid`,
  SKILLS_NOTION_INVALID_JSON: (p: { label: string }) => `ntn returned invalid JSON for ${p.label}`,
  SKILLS_NOTION_INVALID_CURSOR: 'Notion Agent Plugins pagination returned an invalid cursor',
  SKILLS_NOTION_NO_PACKS: 'Notion returned no packs for the authenticated workspace',
  SKILLS_NOTION_NO_MATCHING_PACKS: (p: { requested: string[] }) =>
    `No matching Notion packs found for: ${p.requested.join(', ')}`,
  SKILLS_NOTION_PACK_CHANGED: (p: { pack: string }) =>
    `Notion pack ${JSON.stringify(p.pack)} changed while preparing installation`,
  SKILLS_NOTION_PACK_PREPARE_FAILED: (p: { pack: string; detail: string }) =>
    `Failed to prepare Notion pack ${JSON.stringify(p.pack)}: ${p.detail}`,
  SKILLS_NOTION_PACK_NO_SKILLS: 'pack contains no valid skills',
  SKILLS_USE_AGENT_UNSUPPORTED: [
    (p: { agent: string }) => `Running ${p.agent} is not supported yet.`,
    (p: { supported: string[] }) =>
      `Supported agents for skills use --agent: ${p.supported.join(', ')}`,
  ],
  SKILLS_USE_AGENT_COMMAND_NOT_FOUND: (p: { agent: string; command: string }) =>
    `Could not launch ${p.agent}: command not found: ${p.command}`,
  SKILLS_USE_AGENT_WILDCARD: "skills use --agent does not support '*'; specify exactly one agent.",
  SKILLS_USE_MULTIPLE_AGENTS: 'skills use --agent accepts exactly one agent.',
  SKILLS_USE_NO_MATCHING_SKILL: [
    (p: { selector: string }) => `No matching skill found for: ${p.selector}`,
    availableSkillsFix,
  ],
  SKILLS_SEARCH_FAILED: (p: { detail: string }) => `Could not search for skills: ${p.detail}`,
  SKILLS_SOURCE_FETCH_FAILED: (p: { source: string; detail: string }) =>
    `Could not fetch ${p.source}: ${p.detail}`,
  SKILLS_SOURCE_DISPOSED:
    'This source was already disposed. Resolve it again with resolveSource().',
  SKILLS_DUPLICATE_SKILL_NAME: [
    (p: { skills: string[] }) =>
      [
        'Several folders declare the same skill name:',
        ...p.skills.map((skill) => `  - ${skill}`),
      ].join('\n'),
    "Select another skill, or install with duplicates: 'first'.",
  ],
  SKILLS_SKILL_CONTAINS_SYMLINKS: [
    (p: { links: string[] }) =>
      ['Skills contain symlinks:', ...p.links.map((link) => `  - ${link}`)].join('\n'),
    "Remove the symlinks from the source, or install with symlinks: 'follow'.",
  ],
  SKILLS_AGENT_NOT_ALLOWED: (p: { agents: string[] }) =>
    `Not allowed by config.agents: ${p.agents.join(', ')}`,
  SKILLS_NO_TARGET_AGENTS: [
    'No allowed agents to target.',
    'Name agents that config.agents allows, or widen config.agents.include.',
  ],
  SKILLS_GLOBAL_INSTALL_UNSUPPORTED: (p: { agent: string }) =>
    `${p.agent} does not support global skill installation`,
  SKILLS_INSTALL_FAILED: (p: { skill: string; agent: string; detail: string }) =>
    `Failed to install ${p.skill} for ${p.agent}: ${p.detail}`,
  SKILLS_REMOVE_FAILED: (p: { skill: string; detail: string }) =>
    `Failed to remove ${p.skill}: ${p.detail}`,
  SKILLS_LOCK_WRITE_FAILED: (p: { detail: string }) =>
    `Skills were installed but the lock file could not be updated: ${p.detail}`,
  SKILLS_PROVIDER_ALREADY_REGISTERED: (p: { id: string }) =>
    `Provider with id "${p.id}" already registered`,
});

const gitCodes = defineDiagnosticCodes({
  SKILLS_UNSUPPORTED_GIT_TRANSPORT: (p: { transport: string }) =>
    `Unsupported Git transport: ${p.transport}`,
  SKILLS_GIT_CLONE_TIMEOUT: (p: { seconds: number }) =>
    `Clone timed out after ${p.seconds}s. Common causes:\n  - Large repository: raise the timeout with SKILLS_CLONE_TIMEOUT_MS=600000 (10m)\n  - Slow network: retry, or clone manually and pass the local path to 'skills add'\n  - Private repo without credentials: ensure auth is configured\n      - For SSH: ssh-add -l (to check loaded keys)\n      - For HTTPS: gh auth status (if using GitHub CLI)`,
  SKILLS_GIT_AUTH_FAILED: (p: { url: string; sshUrl?: string; host: string }) =>
    `Authentication failed for ${p.url}.\n  - For private repos, ensure you have access\n` +
    (p.sshUrl
      ? `  - Retry with SSH: npx skills add ${p.sshUrl}\n  - Check access with: gh auth status -h ${p.host} or ssh -T git@${p.host}`
      : `  - For SSH: Check your keys with 'ssh -T git@github.com'\n  - For HTTPS: Run 'gh auth login' or configure git credentials`),
  SKILLS_GIT_SAML_SSO_BLOCKED: (p: { url: string; sshUrl: string; host: string }) =>
    `GitHub blocked HTTPS access to ${p.url} because the organization enforces SAML SSO.\n  skills tried your existing git credentials and available fallbacks, but none succeeded.\n  - Re-authorize your GitHub credentials/app for that org's SSO policy\n  - Or rerun with SSH: npx skills add ${p.sshUrl}\n  - Verify access with: gh auth status -h ${p.host} or ssh -T git@${p.host}`,
  SKILLS_GIT_CLONE_FAILED: (p: { url: string; detail: string }) =>
    `Failed to clone ${p.url}: ${p.detail}`,
});

const archiveCodes = defineDiagnosticCodes({
  SKILLS_ARCHIVE_UNSAFE_PATH: (p: { path: string }) => `Archive contains unsafe path: ${p.path}`,
  SKILLS_ARCHIVE_ENCRYPTED_ENTRY: 'Encrypted zip entries are not supported',
  SKILLS_ARCHIVE_LINK_ENTRY: 'Archive links are not supported',
  SKILLS_ARCHIVE_TOO_MANY_FILES: (p: { count: number; max: number; overrideEnv?: string }) =>
    `Archive contains too many files (${p.count}). Maximum is ${p.max}.${p.overrideEnv ? ` Set ${p.overrideEnv} to override.` : ''}`,
  SKILLS_ARCHIVE_TOO_LARGE: (p: { maxBytes: number; overrideEnv?: string }) =>
    `Archive extracts to more than ${p.maxBytes} bytes.${p.overrideEnv ? ` Set ${p.overrideEnv} to override.` : ''}`,
});

const configCodes = defineDiagnosticCodes({
  SKILLS_CONFIG_PARSE_ERROR: [
    (p: { path: string; line?: number; col?: number; detail: string }) =>
      `Invalid YAML in ${p.path}${p.line !== undefined ? `:${p.line}${p.col !== undefined ? `:${p.col}` : ''}` : ''}: ${p.detail}`,
    'Fix the YAML syntax error or run `skills config validate` to inspect the file.',
  ],
  SKILLS_CONFIG_UNKNOWN_KEY: [
    (p: { path: string; key: string; valid?: string[] }) =>
      `Unknown config key "${p.key}" in ${p.path} (ignored)`,
    (p: { path: string; key: string; valid?: string[] }) => {
      const candidates = p.valid?.length ? closestAgents(p.key, p.valid) : [];
      return candidates.length > 0 ? `Did you mean ${candidates.join(', ')}?` : '';
    },
  ],
  SKILLS_CONFIG_LOCAL_KEY_IGNORED: [
    (p: { path: string; key: string }) =>
      `Config key "${p.key}" in ${p.path} is global-only and was ignored`,
    (p: { path: string; key: string }) =>
      `Set it in your global config instead: skills config set -g ${p.key} <value>`,
  ],
  SKILLS_CONFIG_INVALID_VALUE: (p: { path: string; key: string; expected: string }) =>
    `Invalid value for "${p.key}" in ${p.path}: expected ${p.expected} (ignored)`,
  SKILLS_CONFIG_INVALID_AGENTS: [
    (p: { path: string; key: string; invalid: string[]; valid: string[] }) =>
      `Unknown agent(s) in "${p.key}" (${p.path}): ${p.invalid.join(', ')} (ignored)`,
    (p: { path: string; key: string; invalid: string[]; valid: string[] }) =>
      formatValidAgentsFix(p.invalid, p.valid),
  ],
  SKILLS_CONFIG_DUPLICATE_FILE: [
    (p: { path: string; ignoredPath: string }) =>
      `Found both ${p.path} and ${p.ignoredPath}; using ${p.path}`,
    (p: { path: string; ignoredPath: string }) =>
      `Remove ${p.ignoredPath} so only one config file exists in that directory.`,
  ],
  SKILLS_CONFIG_KEY_GLOBAL_ONLY: [
    (p: { key: string }) => `"${p.key}" can only be set in global config`,
    (p: { key: string }) => `Run with --global (-g): skills config set -g ${p.key} <value>`,
  ],
  SKILLS_CONFIG_UNKNOWN_SET_KEY: [
    (p: { key: string; valid: string[] }) => `Unknown config key: ${p.key}`,
    (p: { key: string; valid: string[] }) =>
      `${formatDidYouMean(closestAgents(p.key, p.valid))}Valid keys: ${p.valid.join(', ')}`,
  ],
  SKILLS_CONFIG_FILE_EXISTS: [
    (p: { path: string }) => `Config file already exists: ${p.path}`,
    'Edit it with `skills config edit` or pass `--force` to overwrite.',
  ],
});

const baseDiagnostics = defineDiagnostics({ codes: baseCodes });
export const gitCloneDiagnostics = defineDiagnostics({ codes: gitCodes });
export const rejectedArchiveDiagnostics = defineDiagnostics({ codes: archiveCodes });
export const configDiagnostics = defineDiagnostics({ codes: configCodes });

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
  return Object.defineProperty(Object.assign({}, ...catalogs), 'is', {
    value: (error: unknown) => catalogs.some((catalog) => catalog.is(error)),
  });
}

export const diagnostics = mergeCatalogs(
  baseDiagnostics,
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

/** @deprecated */
export function isDiagnostic(error: unknown, ...codes: DiagnosticCode[]): error is Diagnostic {
  return diagnostics.is(error) && codes.includes(error.code);
}

type WarningHandler = (warning: Diagnostic<unknown>) => void;
const warningHandlers = new AsyncLocalStorage<WarningHandler>();

export function warn(warning: Diagnostic<unknown>): void {
  const handler = warningHandlers.getStore();
  if (handler) {
    handler(warning);
  } else {
    console.warn(formatError(warning));
  }
}

export function withWarnings<T>(
  handler: WarningHandler | undefined,
  fn: () => Promise<T>
): Promise<T> {
  return warningHandlers.run(handler ?? (() => {}), fn);
}
