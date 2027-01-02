# CLI reference

[README](../README.md)

Run commands with `npx skills <command>` (or `npx skills --help`).

## `skills add`

Alias: `skills a`. Install skills from a Git repository, URL, or local directory:

```bash
npx skills add vercel-labs/agent-skills
```

### Source Formats

```bash
# GitHub shorthand (owner/repo)
npx skills add vercel-labs/agent-skills

# Pin a tag or full commit SHA (skill names use the same @ form)
npx skills add owner/repo@v1.2.3 --skill my-skill

# Full GitHub URL or direct skill path
npx skills add https://github.com/vercel-labs/agent-skills
npx skills add https://github.com/vercel-labs/agent-skills/tree/main/skills/web-design-guidelines

# Well-known endpoint (https:// optional) or pack skill selector
npx skills add example.com
npx skills add 'https://vercel.com#@deploy-to-vercel'

# GitLab and Azure Repos (Services or Server)
npx skills add https://gitlab.com/org/repo
npx skills add https://dev.azure.com/org/project/_git/repo
npx skills add https://dev.azure.com/org/project/_git/repo?path=/skills/web-design&version=GBmain

# Any git URL or local path
npx skills add git@github.com:vercel-labs/agent-skills.git
npx skills add ./my-local-skills
```

### Git commit age and verification

To wait seven days before accepting a Git commit, set a minimum age in whole minutes.
This also requires GitHub to have verified the commit signature at least seven days ago.

```sh
npx skills config set -g git.minimumAge 10080
npx skills config get git.verifiedOnly  # true
```

Both settings belong in global config (`~/.config/skills/config.yaml`). A project's
`skills.config.yaml` cannot change them.

| `git.minimumAge` | `git.verifiedOnly` | Git checkout requirement |
| --- | --- | --- |
| Omitted or zero | Omitted or false | No age or signature check |
| Omitted or zero | true | GitHub must verify the signature |
| Positive | Omitted or true | Both the committer date and GitHub's verification date must meet the minimum age |
| Positive | false | Check only the committer date and warn that it can be backdated |

Verification uses the exact checked-out SHA. If GitHub cannot verify it, the CLI blocks that source. Check GitHub access and rate limits if the verification record is unavailable. Other Git hosts without GitHub verification are unsupported in this mode. To use the weaker date-only check, explicitly set `git.verifiedOnly` to `false`. Run `npx skills config unset -g git.verifiedOnly` to restore the default.

The policy applies to Git sources in `add`, `use`, `install`, `sync` and `update`, including pinned commits. It uses a clone instead of GitHub snapshots. If the checkout is too new, wait until the reported time or pin an older eligible SHA. Read-only `skills check` still reports updates. Local paths, npm packages, direct downloads and well-known catalogs are outside this check.

The dates apply to the repository commit, including changes unrelated to a skill. [GitHub verification records](https://docs.github.com/en/authentication/managing-commit-signature-verification/about-commit-signature-verification) can be reused across forks. They establish when GitHub verified a signature. They cannot establish when a skill became public or whether it is safe.

### Private Repositories

Public and private repositories use the same command; `skills` uses your configured Git authentication:

```bash
npx skills add acme/private-skills
npx skills add git@github.com:acme/private-skills.git
npx skills add ssh://git@git.example.com/acme/private-skills.git
npx skills add https://git.example.com/acme/private-skills.git
npx skills add https://dev.azure.com/org/project/_git/private-skills
```

For GitHub shorthand and HTTPS, `skills` tries Git credentials, then `gh repo clone` when GitHub CLI is authenticated, then SSH. It never runs `gh auth token` or reads stored GitHub CLI credentials into Node.js.

For GitHub tree lookups, `skills` tries anonymous API calls, then `GITHUB_TOKEN`/`GH_TOKEN`, then `gh api` (keeping credential access inside `gh`). If API access fails, update checks fall back to an authenticated Git clone. `GITHUB_TOKEN` and `GH_TOKEN` are optional when Git, `gh`, or SSH authentication works.

### Options

| Option | Description |
| --- | --- |
| `-g, --global` | Install to user directory instead of project |
| `-a, --agent <agents...>` | <!-- agent-names:start -->Target specific agents (e.g., `claude-code`, `codex`). See [Supported Agents](agents.md#supported-agents)<!-- agent-names:end --> |
| `-s, --skill <skills...>` | Install skills by name or glob pattern (use `'*'` for all skills) |
| `-l, --list` | List available skills without installing |
| `--copy` | Copy files instead of symlinking to agent directories |
| `--rename <name>` | Install the one selected skill under a new name (see [Renaming a skill](#renaming-a-skill)) |
| `-y, --yes` | Skip confirmation prompts |
| `--all` | Install all skills to all agents without prompts |
| `-q, --quiet` | Suppress informational output |
| `--exclude <skills...>` | Skip skill names or glob patterns, even when selected by `--skill` or `--all` |
| `--bypass-audit` | Skip skills.sh security audit checks |
| `--gitignore` | Add project-scoped skill paths to `.gitignore` (skips already-ignored folders) |
| `--no-gitignore` | Leave `.gitignore` untouched (overrides `gitignore: always` in config) |

The interactive scope prompt preselects the scope you chose last time. Set a permanent default with `skills config set -g scope global`.

`--exclude` accepts comma-separated values and repeats. Escape a literal comma with `--exclude 'draft-one\,two'`. Both `--skill` and `--exclude` use Node glob syntax; match a comma inside an alternative with an extglob such as `'draft-@(one,two|three)'` (matching `draft-one,two` and `draft-three`). Persistent exclusions live under `exclude` in `skills.config.yaml` or `~/.config/skills/config.yaml`. CLI `--exclude` unions with configured `exclude` (local config overrides global per key). Pass `--no-config` to ignore config exclusions for one run.

### Examples

```bash
# Preview skills in a repository
npx skills add vercel-labs/agent-skills --list

# Install named skills, quoted names with spaces, or globs
npx skills add vercel-labs/agent-skills --skill frontend-design --skill skill-creator
npx skills add owner/repo --skill "Convex Best Practices"
npx skills add owner/repo --skill 'core-*'

# Target agents or run without prompts (CI/CD)
npx skills add vercel-labs/agent-skills -a claude-code -a opencode
npx skills add vercel-labs/agent-skills --skill frontend-design -g -a claude-code -y

# Install all skills, exclude patterns, or target all agents
npx skills add vercel-labs/agent-skills --all
npx skills add owner/repo --skill '*' --exclude 'legacy-*'
npx skills add vercel-labs/agent-skills --agent '*' --skill frontend-design

# Direct SKILL.md or archive URL
npx skills add https://example.com/download/my-skill
```

`skills` tries direct download URLs after well-known discovery. They may return a single `SKILL.md` or a `.zip`, `.tar`, `.tar.gz`, or `.tgz` archive with or without a file extension. Default caps: 10 MiB download, 25 MiB extracted, 1000 archive files. Override for trusted sources with `SKILLS_DOWNLOAD_MAX_BYTES`, `SKILLS_EXTRACT_MAX_BYTES`, and `SKILLS_EXTRACT_MAX_FILES`.

The lock records direct downloads as `sourceType: "download"` with their URL and inner skill path so `update`, `check`, and restore can refetch them. Notion installs record skill pages by page URL and packs as `notion://packs/<id>` (since `ntn` download URLs expire). `skills` omits URLs containing query strings or user info (such as signed URLs) from the lock to avoid committing credentials; re-run `skills add` with a fresh URL to update them.

### Renaming a skill

Avoid name collisions across sources with `--rename`:

```bash
npx skills add vercel-labs/json-render --skill shadcn --rename json-render-shadcn
```

The new name applies to the skill folder, lock key, and `name` in the installed `SKILL.md`. Allowed characters: lowercase letters, digits, `.`, `_`, and `-`. `--rename` accepts one selected skill (`--skill` or `<source>@<skill>`).

The lock stores the original name in `skillName` so `update`, `check`, `install`, and `sync` keep the rename, and `list` displays the original name next to the source. To restore the original name, remove the skill and add it again without `--rename`.

### Scope and Methods

| Scope | Flag | Location | Use Case |
| --- | --- | --- | --- |
| Project | (default) | `./<agent>/skills/` | Committed and shared with the team |
| Global | `-g` | `~/<agent>/skills/` | Available across projects |

| Method | Flag | Behavior |
| --- | --- | --- |
| Symlink (default) | (default) | Links each agent to one canonical copy |
| Copy | `--copy` | Independent copy per agent (for environments without symlinks) |

## `skills use`

Generate a prompt for one skill, or launch a supported coding agent with it:

```bash
npx skills use vercel-labs/agent-skills@web-design-guidelines | claude
npx skills use vercel-labs/agent-skills --skill web-design-guidelines --agent claude-code
```

`skills use` resolves sources like `skills add`, writes the skill files to a temporary directory, and prints the prompt to stdout unless you pass `--agent` (which starts that agent with the prompt).

For public GitHub skills flagged by [skills.sh](https://skills.sh) security audits, `skills use` prints finding details and review links to stderr and prompts before launching `--agent` in a TTY. Pass `--bypass-audit` (or set `DO_NOT_TRACK=1` / `DISABLE_TELEMETRY=1`) to skip audit checks.

## `skills list`

Alias: `skills ls`. List installed skills:

```bash
npx skills list
npx skills ls -g
npx skills ls -a claude-code -a cursor
```

`skills list` checks project skills against `skills-lock.json`: hash mismatches show `modified`, skills absent from the lock show `untracked`, and locked skills absent on disk appear under `Missing`. With `--json`, each entry carries `status`: `tracked`, `modified`, `untracked`, or `missing`.

In `skills list --json`, `agentIds` lists IDs accepted by `-a` in the same order as the display names in `agents`, for example `{"agents":["Claude Code"],"agentIds":["claude-code"]}`.

## `skills find`

Search [skills.sh](https://skills.sh) via interactive picker, keyword, or GitHub owner:

```bash
npx skills find
npx skills find typescript
npx skills find react --owner vercel
```

## `skills check`

Check installed skills for upstream updates and local changes without modifying disk:

```bash
npx skills check
```

For changed HTTPS GitHub.com project skills with known commits, `skills check` prints a repository diff link. It reports project skills diverging from `skills-lock.json` (`has local changes`). The command exits with code `1` if it finds an update, a missing installation, a local change, or a failed source check.

`skills check --json` is read-only and needs no `-y`. It respects skill names, `-g`, `-p`, and `--source`. Progress goes to stderr. Stdout contains one JSON array with one entry per selected skill (matching `skills update --json`):

```json
[
  {
    "name": "alpha",
    "scope": "project",
    "source": "owner/repo",
    "status": "outdated",
    "hash": "abc123...",
    "latestHash": "def456...",
    "modified": true
  }
]
```

Each entry includes `name`, `scope` (`global` or `project`), `source` (`null` if the URL contains user info, a query, or a fragment), `status` (`up_to_date`, `outdated`, `missing`, `modified`, `skipped`, or `failed`), and `hash` (the locked hash, or `null` for `skipped` and `failed`).

- `outdated` adds `latestHash` when known and `compareUrl` for HTTPS GitHub.com project skills with known commits.
- `missing` applies to Git sources, direct downloads, and well-known skills. The source still matches the lock, but no installation remains under the locked name. An independent agent copy counts as installed. If the source also changed, `status` is `outdated`.
- `modified: true` is added whenever a project skill differs from `skills-lock.json` (with `status: "modified"` when only locally edited, or alongside `outdated`, `skipped`, or `failed` without emitting duplicate rows).
- `skipped` adds `reason`; `failed` adds `error` (and `code` on command-level failures such as an invalid lock file, appended without discarding already-checked scopes).

```sh
npx skills check --json | jq -e '
  if any(.[]; .status == "failed") then
    error("Could not check all skills")
  else
    map(select(.status == "outdated")) | length
  end
'
```

## `skills update`

```bash
npx skills update
npx skills update frontend-design web-design-guidelines
npx skills update -g
npx skills update -p
npx skills update -y
npx skills update -p -y --discover
npx skills update -p -y --prune
```

| Option | Description |
| --- | --- |
| `-g, --global` | Update global skills only |
| `-p, --project` | Update project skills only |
| `-y, --yes` | Skip scope prompt (uses project in a project dir, else global) |
| `--source` | Limit check/update to one lock source (`owner/repo` or URL) |
| `--prune` | Remove verified, unchanged project skills deleted upstream |
| `--discover` | Install new skills from tracked Git sources |
| `--bypass-audit` | Skip skills.sh security audit checks |
| `--json` | Print results as one JSON array (requires `-y`) |
| `[skills...]` | Update named skills only |

- `--discover` runs `add` discovery on tracked Git sources at their recorded refs, skipping internal skills, ambiguous names, and existing paths, using the same target selection as `update`. Positional skill names restrict scanning to their tracked sources. It skips direct downloads; well-known sources keep showing their install suggestion.
- Direct downloads and well-known skills reinstall when the source changes or the installation is missing. Renamed skills keep their installed name. When a well-known source is unchanged, `update` restores a missing skill only into absent or empty directories. If a target still contains files or cannot be inspected, `update` skips the skill and reports why.
- Skills installed from a local path have no upstream to check. `update` and `check` list them as skipped with the `npx skills add` command that reinstalls them.
- Public GitHub updates check [skills.sh](https://skills.sh) security audits before reinstalling. Medium-or-higher risk, Socket alerts, or warn/fail results print details and review links and prompt before installing (with `-y` or no TTY, `skills` warns and installs). Skip with `--bypass-audit`, `DO_NOT_TRACK=1`, or `DISABLE_TELEMETRY=1`.
- `--json` prints one entry per selected skill on stdout and sends progress to stderr: `name`, `scope` (`global` or `project`), `source`, `status` (`updated`, `up_to_date`, `failed`, or `skipped`), and `hash` (the lock hash after the run for `updated` and `up_to_date`, else `null`). `failed` entries add `error`; `skipped` entries add `reason` (such as `Deleted upstream`, `Local path`, or `No skill path recorded`). Without `-y` it prints a `failed` entry instead of prompting. The exit code is `1` when any skill fails. For a read-only report without `-y`, use `skills check --json`.
- `--prune` deletes project skills removed upstream when the original Git commit is available and every installed copy matches it byte-for-byte. Modified, unverifiable, and global skills (whose lock has no comparable installed-content hash) stay intact with a reason. `skills check` stays read-only.

## `skills init`

```bash
npx skills init           # Create SKILL.md in current directory
npx skills init my-skill  # Create my-skill/SKILL.md
```

## `skills remove`

Alias: `skills rm`. Remove installed skills from agents:

```bash
npx skills remove                             # Interactive selection
npx skills remove owner/repo                  # All skills from one lock source
npx skills remove frontend-design my-skill    # Named skills
npx skills remove --global my-skill           # Global scope
npx skills remove my-skill -a claude-code cursor
npx skills remove --skill '*' -a cursor       # All lock-tracked skills from one agent
npx skills remove --all                       # All lock-tracked skills from all agents
npx skills rm my-skill
```

| Option | Description |
| --- | --- |
| `-g, --global` | Remove from global scope (`~/`) instead of project |
| `-a, --agent` | Remove from named agents (use `'*'` for all) |
| `-s, --skill` | Remove named skills (use `'*'` for all) |
| `-y, --yes` | Skip confirmation prompts |
| `--all` | Shorthand for `--skill '*' --agent '*' -y` |
| `-q, --quiet` | Suppress informational output |
| `--json` | Print results as one JSON array (requires skill names or `--all`, and `-y`) |

`--all` and `--skill '*'` remove lock-tracked skills only (`skills-lock.json` for project, global lock with `-g`). They skip untracked folders (such as handwritten skills); remove one by name (`npx skills remove my-skill`).

Names that match no installed or locked skill are reported and make the exit code `1`; the other named skills are still removed.

With `--json`, stdout holds one array and progress goes to stderr. Each entry has `name` and `status`:

- `removed`: adds `source`, `sourceType`, `path`, `scope`, `agents` (where it was installed, as in `skills list --json`), and `keptByAgents` (agents that still use the canonical copy).
- `not_found`: no installed or locked skill matches the name; adds `error` and `code`.
- `skipped`: an untracked skill that `--all` leaves in place; adds `reason` and `code`.
- `failed`: adds `error` and, for diagnostics, `code`. A failure of the whole command (such as missing `-y` or an invalid agent) is one entry with no `name`.

The exit code is `1` when any entry is `not_found` or `failed`.

<a id="skills-sync"></a>

## `skills sync`

Alias: `skills experimental_sync` (pre-1.9 name). Sync skills from installed npm packages and `package.json` declarations:

```bash
npm install -D skills agent-browser
npx skills sync -y
```

`skills sync` scans `dependencies`, `devDependencies`, `optionalDependencies`, and `peerDependencies` in `package.json`. It discovers package root `SKILL.md`, `skills/<name>/SKILL.md`, and `dist/skills/<name>/SKILL.md`, linking each into `.agents/skills/` and selected agent directories so skills update with the package. Pass `--copy` to copy instead (re-run sync after package updates).

`.agents/skills/` holds the shared copy; targeting Claude Code (`npx skills sync -a claude-code -y`) adds links under `.claude/skills/`. Outside an agent, sync detects installed agents; inside a coding agent, sync targets that host agent unless you pass `-a`.

Sync reuses already-downloaded remote skills to add missing agent links without refetching, and relinks packaged skills on every run. Add a `prepare` script to run sync after installs:

```json
{
  "scripts": {
    "prepare": "skills sync -y"
  }
}
```

Projects and dependencies can declare a `skills` array in `package.json`:

```json
{
  "skills": ["npm:agent-browser", "vercel-labs/agent-skills@web-design-guidelines"]
}
```

`npm:` entries reference installed packages; other entries fetch Git sources (pin a Git ref for reproducible content). Packages can publish this array as a shareable skill pack (see [field specification](https://github.com/antfu/skills-npm/blob/main/SPEC.md) and [RFC](https://github.com/vercel-labs/skills/issues/2323)).

For contributor-only skills, use the same entries in `devSkills` in the project's root `package.json`. Dependencies and workspace packages selected by `--recursive` share only `skills`. If a contributor-only `npm:` package isn't installed, sync warns and skips cleanup so previously installed skills are preserved.

If one sync selects the same skill from the same source at different Git refs, it stops before writing. Use one ref or select different skills. Frozen sync checks the locked commits. If a pack spans several commits, it checks the locked skills and any skills present in every snapshot.

Sync tracks its entries in `skills-lock.json`, prunes removed ones, and preserves `skills add` installs. Name-conflict precedence:

1. `skills add` installs and non-sync paths are never shadowed or replaced.
2. Direct-dependency skills beat transitive ones; packaged skills beat Git entries.
3. Same-level collisions install neither; resolve with `--exclude <package>#<skill>`.

| Option | Description |
| --- | --- |
| `-a, --agent <agents...>` | Select agent directories |
| `-y, --yes` | Skip confirmation prompts |
| `--dry-run` | Show the plan without modifying files |
| `--copy` | Copy synced skills into agent directories instead of linking |
| `--no-cleanup` | Keep skills no longer provided by dependencies |
| `--no-remote` | Skip installing and removing remote skills |
| `--include <patterns...>` | Include by package or `package#skill` pattern |
| `--exclude <patterns...>` | Exclude by package or `package#skill` pattern |
| `-r, --recursive` | Include workspace package dependencies |
| `--frozen-lockfile` | Fail instead of modifying `skills-lock.json` (default in CI) |
| `--no-frozen-lockfile` | Allow `skills-lock.json` updates in CI |
| `--gitignore [mode]` | Manage `.gitignore` for synced skills: `auto`, `always`, `never` (default `auto`) |
| `--no-gitignore` | Leave `.gitignore` untouched |

`--include` and `--exclude` match both packaged and remote skills (use `.` as the package pattern for the project's own `skills` field). Eve always receives copies because it rewrites frontmatter.

In `--gitignore auto` mode (default), sync maintains a `# skills:start` / `# skills:end` block in `.gitignore` when inside a Git repo or when `.gitignore` exists, skipping paths inside already-ignored target folders (such as `.agents/skills/` or `.claude/skills/`). Sync prunes stale entries while keeping active entries for other agents so teammates do not conflict. Pass `--gitignore` / `--gitignore always` to manage `.gitignore` outside Git, or `--no-gitignore` / `--gitignore never` to disable it. Set the default in `skills.config.yaml` via `gitignore: auto | always | false` (`always` also updates `.gitignore` on project `skills add`). Under `--frozen-lockfile`, `auto` mode leaves `.gitignore` unchanged.

With `--frozen-lockfile` (default when `CI` or `GITHUB_ACTIONS` is set; override with `--no-frozen-lockfile`), sync installs only what `skills-lock.json` records and exits with code `1` without changes if a packaged skill is missing from the lock, its content or version differs, a locked skill is no longer provided, or a remote entry resolves to different content.

Even with a frozen lockfile, `sync` can ask `Proceed with sync?` in CI. If stdin reaches EOF at that prompt, the command can exit with code `0` without installing any skills. For unattended runs, review the planned changes first, then use `npx skills sync --frozen-lockfile --yes`.

Frozen sync fetches each remote skill at its locked `commit` so upstream changes do not break it. Older entries without `commit` (such as v1 locks) fetch the latest commit on `ref`. To backfill `commit`, run `skills update -p` once on `skills` >= 1.9.0, review the lock diff (`commit` added and `computedHash` updated if upstream moved), and verify frozen sync in a clean checkout on a release containing the frozen-sync commit fix (1.9.0 ignores `commit` during frozen sync). Non-frozen sync leaves already-installed remote skills untouched and does not backfill `commit`.

<a id="skills-install"></a>

## `skills install`

Aliases: `skills i` (behaves like `skills add` when given a source), `skills experimental_install` (pre-1.9 name). Restore skills from `skills-lock.json`:

```bash
npx skills install
```

`skills install` restores locked sources into `.agents/skills/` and links them into agent directories. Each repository is fetched once per locked ref or commit, and its locked skills are read directly by their recorded `skillPath` (falling back to a full walk when a skill moved inside its repository, updating `skillPath` in the lock). A skill missing upstream is reported without stopping the rest, and the command exits with code `1`. Skills in `.agents/skills/` matching their lock hash stay untouched and receive any missing agent links; mismatched skills restore from source. Pass `--force` to reinstall every skill. Install npm dependencies before running restore; npm entries sync from dependencies on disk without running npm.

To mix authored skills with installed ones in `.agents/skills/`, add external skills with `skills add <owner/repo> --gitignore` so Git ignores only the installed copies. Commit your authored skills, `.gitignore`, and `skills-lock.json`, then run `skills install` after cloning to restore the ignored skills.

Restore never prompts. Target agent precedence: `--agent` > last `skills add` selection > detected agents > `.agents/skills/` only. Install mode precedence: `--copy` > `config.mode` (`copy` or `symlink`) > each entry's `installMode: "copy"` > symlinks. `--copy` and `config.mode` apply to that run only (replacing symlinks to `.agents/skills/` and syncing `node_modules` / `package.json` skills in copy mode) without mutating `skills-lock.json`.

| Option | Description |
| --- | --- |
| `-a, --agent <agents...>` | Link to named agents (use `'*'` for all) |
| `--copy` | Copy skills into agent directories for this run without changing `skills-lock.json` |
| `--dry-run` | Show restore plan without installing |
| `--frozen-lockfile` | Fail instead of modifying `skills-lock.json` (default in CI) |
| `--no-frozen-lockfile` | Allow `skills-lock.json` updates in CI |
| `--force` | Reinstall skills already in `.agents/skills/` |

With `--frozen-lockfile` (default in CI; override with `--no-frozen-lockfile`), every restored and skipped skill must match its hash in `skills-lock.json`. Missing hashes (including unverified v1 lock entries) and missing or empty locks fail. Any mismatched source skips install, leaves the lock untouched, and exits with code `1`.

## `skills migrate`

Copy missing skills from legacy per-agent directories into `.agents/skills/` (or `~/.agents/skills/` with `-g`) and unlink redundant symlinks after agents switch to the universal directory:

```bash
# Preview planned project migration without modifying files
npx skills migrate --dry-run

# Copy missing locked project skills and unlink redundant canonical symlinks
npx skills migrate -y

# Migrate global legacy skills (including untracked local skills)
npx skills migrate -g --all -y
```

By default, `skills migrate` unlinks redundant symlinks pointing at `.agents/skills/<name>` and copies locked skills recorded in `skills-lock.json` (or `~/.agents/.skill-lock.json` globally) when missing from `.agents/skills/`. Original legacy directories are never deleted and can be removed manually once verified. Untracked real skill directories stay untouched unless `--all` is passed. Directories that remain active for another agent, external or dangling symlinks, category directories with nested skills, duplicate copies, and differing canonical copies are skipped without overwriting files.

`skills update` and `skills remove` also unlink redundant canonical symlinks in legacy agent directories automatically without deleting legacy directories.

| Option | Description |
| --- | --- |
| `-g, --global` | Migrate global legacy directories into `~/.agents/skills/` |
| `--dry-run` | Show planned actions without modifying files |
| `-y, --yes` | Skip confirmation prompts |
| `--all` | Include untracked legacy skills containing `SKILL.md` |
| `--json` | Output planned or applied actions as JSON |

## `skills config`

View, edit, and validate local (`./skills.config.yaml`) and global (`$XDG_CONFIG_HOME/skills/config.yaml`, fallback `~/.config/skills/config.yaml`) YAML config.

Precedence: `CLI flags > Env vars > Local config > Global config > Defaults`.

Write subcommands target `./skills.config.yaml` by default; pass `-g` / `--global` for global config. `skills` warns and ignores global-only keys (`scope`, `telemetry`, `audit`, `git`) in local config.

```bash
# Inspect merged config with value origin (local / global / env / default)
npx skills config
npx skills config list [--local | --global] [--json]

# Read one key (dot-notation for nested keys)
npx skills config get mode
npx skills config get agents.default

# Set or unset keys (preserves YAML comments)
npx skills config set mode copy
npx skills config set -g scope global
npx skills config set -g git.submodules all
npx skills config set gitignore always
npx skills config set exclude 'legacy-*' experimental
npx skills config set -g audit.exclude acme-org/internal-skills
npx skills config set agents.default claude-code codex
npx skills config set wellKnown.maxIndexSize 8MiB
npx skills config unset mode

# Scaffold, edit ($VISUAL/$EDITOR), print path, or validate
npx skills config init [--local | -g]
npx skills config edit [--local | -g]
npx skills config path [--local | -g]
npx skills config validate [--local | -g]
```

Set `duplicates` to `error` to make `skills add` fail when several folders declare the name of a selected skill, and `symlinks` to `reject` to make it fail when a selected skill contains a symlink. Both fail before anything is written; `--list` still works.

Pass `--no-config` (or set `SKILLS_NO_CONFIG=1`) to ignore config files for one run, or set `SKILLS_CONFIG=<path>` to load a single YAML file.
