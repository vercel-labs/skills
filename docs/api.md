# Programmatic API

[README](../README.md)

Use `skills` as an ESM library (Node.js >= 22.20) to install and manage skills from CLIs, editors, or scaffolders without spawning the CLI.

```bash
npm install skills
```

```ts
import { detectAgents, installSkills, resolveSource } from 'skills';

const { agents } = await detectAgents({ cwd });

// Fetch once, inspect skills, then install without refetching
const source = await resolveSource('vercel-labs/agent-skills', { cwd });
try {
  console.log(source.skills.map((skill) => skill.name));
  const result = await installSkills(source, {
    cwd,
    skills: ['nuxthub'],
    agents: ['claude-code', 'cursor'],
  });
  for (const failure of result.failed) console.warn(failure.message);
} finally {
  await source.dispose();
}
```

## Functions

| Export | Description |
| --- | --- |
| `getSupportedAgents()` | All supported agents (including `universal`): id, name, skill directories |
| `detectAgents(options?)` | Agents installed on this machine or in `cwd`, filtered by `config.agents` |
| `loadConfig(options?)` | Load local/global YAML config files and curated env overrides |
| `resolveSource(source, opts?)` | Fetch a source and list its skills without installing (`SkillSource`) |
| `installSkills(source, opts?)` | Install skills from a source string or `SkillSource` |
| `listSkills(options?)` | Project and global skills with `status`, `targets`, `lock`, and `metadata` |
| `removeSkills(names, options?)` | Remove skills by name or lock source (`*` for all lock-tracked skills) |
| `searchSkills(query, options?)` | Search skills.sh like `skills find` (`source`, `match`, `installs`) |
| `version` | Installed package version |

Sources match `skills add`: GitHub shorthand (`owner/repo`, `owner/repo@skill`), git/HTTPS URLs, well-known endpoints, and local paths (resolved against `cwd`).

Pass `ref` (branch, tag, or full commit SHA) to pin a git source instead of appending `#ref`. Cloned git sources expose `source.commit` for pin checks. GitHub repos fetched without `ref` may take a snapshot fast path with no commit; pass `ref` when you need `source.commit`.

Each `SkillInfo` includes `path` relative to the source root. On duplicate skill names, the first match wins and extras go in `duplicates`. Discovery ignores symlinked folders, so they never count as duplicates.

`SkillSource` owns a temporary clone or download. Call `dispose()` when done. `installSkills` keeps a passed `SkillSource` alive for reuse, and cleans up its own temporary fetch when passed a source string.

### Plain Directory Installs

`universal` targets `<cwd>/.agents/skills/<name>` (or its global path), which every universal agent reads. Pair it with `mode: 'copy'` to stage skills with no agent-specific links:

```ts
await installSkills(source, {
  cwd: stagingDir,
  skills: ['nuxthub'],
  agents: ['universal'],
  mode: 'copy',
  lockfile: false,
  telemetry: false,
  duplicates: 'error', // reject names declared by multiple folders
  symlinks: 'reject', // reject skills containing symlinks
});
```

### Installing Under Another Name

`rename` maps source skill names to new names for the folder, lock key, and `SKILL.md` `name`. The lock keeps the original name for `skills update` and restores; `listSkills` exposes it as `renamedFrom`. Unmapped skills keep their names:

```ts
await installSkills('shadcn/ui', { skills: ['shadcn'], rename: { shadcn: 'shadcn-ui' } });

await installSkills(source, {
  rename: { 'frontend-design': 'acme-frontend', 'skill-creator': 'acme-skill-creator' },
});
```

Throws before writing if a key matches zero skills (`SKILLS_NO_MATCHING_SKILLS`) or multiple skills (`SKILLS_AMBIGUOUS_SKILL_SELECTOR`), if a new name contains characters outside lowercase letters, digits, `.`, `_`, and `-`, or if two skills resolve to the same name (`SKILLS_INVALID_OPTION_VALUE`).

## Behavior

- **No terminal side effects:** Calls never prompt, print, spin, or exit. Pass `onProgress` for progress and `onWarning` for non-fatal issues (skipped invalid `SKILL.md`, skipped unsafe symlink); omitted handlers discard both.
- **Whole-call vs. per-target failures:** Fatal setup errors (invalid source, unknown agent/skill, unreadable lock file) throw a diagnostic (see [Errors](#errors)). Per-skill or per-agent errors complete the call and appear in `result.failed`.
- **Defaults match `skills add -y`:** Without `agents`, `skills` targets the host agent or detected agents. Without `mode`, `skills` symlinks from one shared copy when targets use different directories, and copies otherwise.
- **Lock files:** Installs and removals update `skills-lock.json` (project) or the global lock unless `lockfile: false`. `listSkills()` always returns absolute paths in `lockFiles.project` and `lockFiles.global`, even when a file does not exist or options filter out its scope.
- **Strict installs:** `duplicates: 'error'` rejects selected skills declared by multiple folders; `symlinks: 'reject'` rejects selected skills containing symlinks. Both throw before writing. A selector matching multiple distinct skills (such as `foo-bar` matching `Foo Bar` and `foo_bar`) always throws `SKILLS_AMBIGUOUS_SKILL_SELECTOR`.
- **Cancellation:** `signal` checks run between steps (in-flight clones continue). Aborted calls reject with `signal.reason` (an `AbortError` by default).

## Configuration

Every function accepts `config: SkillsConfig`. Precedence: call options > `config` > defaults. `installSkills()` unions `config.exclude` and `options.exclude` (preserving order and deduplicating) and filters matches even when named in `skills`.

```ts
import { installSkills, loadConfig, type SkillsConfig } from 'skills';

const config: SkillsConfig = {
  scope: 'project', // 'project' | 'global'
  mode: 'auto', // 'auto' | 'symlink' | 'copy'
  lockfile: true,
  gitignore: 'auto', // 'auto' | 'always' | false (true aliases 'auto')
  audit: { enabled: true, exclude: ['acme-org/internal-skills'] }, // or boolean
  fullDepth: false,
  includeInternal: false,
  exclude: ['legacy-*'], // skill names or glob patterns to skip on install
  duplicates: 'first', // 'first' | 'error'
  symlinks: 'follow', // 'follow' | 'reject'
  git: { submodules: 'same-host' }, // 'same-host' | 'all' (global-only in YAML config)
  wellKnown: { maxIndexSize: '1MiB' }, // size string or positive integer bytes, up to 64MiB
  telemetry: true,
  agents: {
    include: ['claude-code', 'cursor'], // allowed targets
    exclude: [], // blocked targets
    default: ['claude-code'], // fallback targets when call names none
  },
};

// Operational APIs do not read config files on disk. Opt in via loadConfig():
const loaded = await loadConfig({ cwd, onWarning: (w) => console.warn(w.message) });
await installSkills('vercel-labs/agent-skills', { cwd, config: { ...loaded.config, ...config }, mode: 'copy' });
```

For [Git commit age and verification](commands.md#git-commit-age-and-verification), pass `git: { minimumAge: 10080 }` to require a seven-day wait and GitHub verification. Set `verifiedOnly: true` alone to require verification without a wait. Explicitly setting `verifiedOnly: false` with a positive age uses the committer date alone and reports a warning through `onWarning`. Pass the policy to `resolveSource` when opening handles so the CLI can fetch a Git checkout instead of a snapshot.

`config.agents` caps allowed targets; call options can narrow it, never widen it. `installSkills` reports disallowed named agents as `SKILLS_AGENT_NOT_ALLOWED` in `result.failed` and installs into the remaining targets, throwing `SKILLS_NO_TARGET_AGENTS` if none remain. `detectAgents` returns allowed agents only. `removeSkills` modifies allowed agents only and throws `SKILLS_AGENT_NOT_ALLOWED` for a disallowed one. `listSkills` reads everything on disk.

`SkillsConfig` matches the YAML schema of `./skills.config.yaml` and `~/.config/skills/config.yaml`. Operational functions (`installSkills`, `detectAgents`, `resolveSource`, `listSkills`, `removeSkills`, `searchSkills`) ignore YAML files on disk; call `loadConfig()` and merge `loaded.config` when needed.

## Telemetry

`installSkills` and `removeSkills` send the same anonymous telemetry as the CLI (public repositories only). Disable it with `telemetry: false`, `DISABLE_TELEMETRY=1`, or `DO_NOT_TRACK=1`. See [telemetry details](troubleshooting.md#telemetry).

## Errors

Errors and warnings are [nostics](https://github.com/antfu/nostics) diagnostics exported as `diagnostics`, shared with the CLI. Each carries a permanent `code` (`SKILLS_*`), a `message`, and optional `fix`. Match one code with `diagnostics.SKILLS_X.is(error)` or any catalog code with `diagnostics.is(error)`:

```ts
import { diagnostics, installSkills } from 'skills';

try {
  await installSkills(source, options);
} catch (error) {
  if (diagnostics.SKILLS_GIT_CLONE_TIMEOUT.is(error)) return retry();
  if (
    diagnostics.SKILLS_GIT_AUTH_FAILED.is(error) ||
    diagnostics.SKILLS_GIT_SAML_SSO_BLOCKED.is(error)
  ) {
    return askForCredentials();
  }
  if (diagnostics.is(error)) console.error(error.code, error.message);
  throw error;
}
```

`isDiagnostic(error, ...codes)` remains supported but is deprecated.

Per-skill failures in `result.failed` carry the same `code` and `message`. Fetch failures propagate the original git, download, or archive diagnostic. Because git hosts report inaccessible private repos as "not found", `SKILLS_GIT_AUTH_FAILED` covers missing repos too; a missing branch, tag, or commit throws `SKILLS_GIT_CLONE_FAILED`.

| Code | Meaning |
| --- | --- |
| `SKILLS_INVALID_OPTION_VALUE` | Wrong option or argument type/value |
| `SKILLS_INVALID_AGENTS` | Unsupported agent id (see `getSupportedAgents()`) |
| `SKILLS_LOCAL_PATH_NOT_FOUND` | Local source path does not exist |
| `SKILLS_GIT_CLONE_TIMEOUT` | Clone timed out; retrying may succeed |
| `SKILLS_GIT_AUTH_FAILED`, `SKILLS_GIT_SAML_SSO_BLOCKED` | Access denied or repository does not exist |
| `SKILLS_GIT_CLONE_FAILED` | Other clone failure (including missing ref) |
| `SKILLS_SOURCE_FETCH_FAILED` | Fetch failed without a more specific code |
| `SKILLS_SEARCH_FAILED` | `searchSkills` failed to reach skills.sh, timed out or got an error response |
| `SKILLS_SOURCE_DISPOSED` | `SkillSource` used after `dispose()` |
| `SKILLS_NO_VALID_SKILLS` | Source contains no valid skills |
| `SKILLS_NO_MATCHING_SKILLS` | Requested skill name not found in source |
| `SKILLS_AMBIGUOUS_SKILL_SELECTOR` | Requested name matches multiple distinct skills |
| `SKILLS_DUPLICATE_SKILL_NAME` | `duplicates: 'error'` hit multiple folders declaring a selected name |
| `SKILLS_INSTALL_NAME_COLLISION` | Two selected or tracked skill names map to the same folder |
| `SKILLS_SKILL_CONTAINS_SYMLINKS` | `symlinks: 'reject'` hit a symlink inside a selected skill |
| `SKILLS_AGENT_NOT_ALLOWED` | `config.agents` blocks the agent |
| `SKILLS_NO_TARGET_AGENTS` | No allowed agent remains to install into or remove from |
| `SKILLS_GLOBAL_INSTALL_UNSUPPORTED` | Agent has no global skills directory |
| `SKILLS_REMOVE_GLOBALLY_TRACKED` | Project remove would delete a skill tracked by the global lock |
| `SKILLS_REMOVE_UNTRACKED_SKIPPED` | Warning: `*` skipped skill folders not tracked by the lock |
| `SKILLS_INVALID_LOCAL_LOCK` | Unreadable `skills-lock.json`; nothing written |
| `SKILLS_INVALID_GLOBAL_LOCK` | Unreadable global `.skill-lock.json`; nothing written |
| `SKILLS_LOCK_WRITE_FAILED` | Skills installed, but lock file update failed |
| `SKILLS_INSTALL_FAILED`, `SKILLS_REMOVE_FAILED` | Writing or removing one skill failed |

Codes are permanent. Minor releases may add new codes, so include a fallback branch for unknown codes.

`onWarning` receives diagnostics too: `SKILLS_SKILL_SKIPPED` (invalid `SKILL.md`), `SKILLS_BROKEN_SYMLINK`, `SKILLS_SYMLINK_OUTSIDE_SKILL`, and `SKILLS_SYMLINK_CYCLE` (unsafe symlink skipped; `data.path` holds the file path, which may lie inside a temporary clone), plus `SKILLS_SUBMODULE_OTHER_HOST` (cross-host submodule skipped; `data.url` holds its URL) and `SKILLS_SUBMODULE_FETCH_FAILED` (submodules could not be initialized, so skills may be incomplete).

## Stability

The API follows semver. [`__snapshots__/tsnapi`](../__snapshots__/tsnapi) snapshots its full surface and [tsnapi](https://github.com/antfu/tsnapi) checks it on every build.

API rules:

- Single entry point (`skills`) with named exports in `src/index.ts`; no internal modules or types exported.
- Hand-written public types in `src/api/types.ts` with no aliases to internal types.
- Required inputs as leading parameters, optional settings in one trailing options object; new behavior uses new optional options.
- Frozen object return values for async calls, never bare arrays.
- Agent IDs typed as `string` and validated at runtime, so new agents do not alter the type snapshot.
- Inputs may widen (such as `agents` accepting objects for Eve subagents); outputs only gain fields or union members.

### Changing the API

```bash
pnpm build                 # fails with a diff when the API changed
pnpm api:update            # accept an additive change
pnpm api:update:breaking   # accept a breaking change (requires a major release)
```

Commit the updated snapshot files alongside the code change.
