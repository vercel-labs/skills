# CLI reference

[Back to the README](../README.md)

Run commands with `npx skills <command>`. For all available options, run `npx skills --help`.

## `skills add`

Install skills from a repository, URL, or local directory:

```bash
npx skills add vercel-labs/agent-skills
```

### Source Formats

```bash
# GitHub shorthand (owner/repo)
npx skills add vercel-labs/agent-skills

# Pin a release tag or full commit. Skill names still use the same @ form.
npx skills add owner/repo@v1.2.3 --skill my-skill

# Full GitHub URL
npx skills add https://github.com/vercel-labs/agent-skills

# Select a skill from a well-known pack
npx skills add 'https://vercel.com#@deploy-to-vercel'

# Direct path to a skill in a repo
npx skills add https://github.com/vercel-labs/agent-skills/tree/main/skills/web-design-guidelines

# GitLab URL
npx skills add https://gitlab.com/org/repo

# Gitea / Forgejo URL (bare repo URLs work on gitea.com, codeberg.org, and other gitea.* hosts)
npx skills add https://codeberg.org/org/repo
npx skills add https://gitea.example.com/org/repo/src/branch/main/skills/my-skill
npx skills add https://codeberg.org/org/repo/src/commit/0123456789012345678901234567890123456789/skills/my-skill

# Self-hosted Gitea on any host: use the gitea: prefix or a .git URL
npx skills add gitea:git.example.com/org/repo
npx skills add gitea:git.example.com/forge/acme/skills
npx skills add https://git.example.com/org/repo.git

# Private Gitea instance: configure a git credential helper or SSH key first,
# or set GITEA_TOKEN for HTTPS clone, download, and update-check requests
GITEA_TOKEN=your-token npx skills add https://gitea.example.com/org/repo

# Gitea / Forgejo URL (bare repo URLs work on gitea.com, codeberg.org, and other gitea.* hosts)
npx skills add https://codeberg.org/org/repo
npx skills add https://gitea.example.com/org/repo/src/branch/main/skills/my-skill
npx skills add https://codeberg.org/org/repo/src/commit/0123456789012345678901234567890123456789/skills/my-skill

# Self-hosted Gitea on any host: use the gitea: prefix or a .git URL
npx skills add gitea:git.example.com/org/repo
npx skills add gitea:git.example.com/forge/acme/skills
npx skills add https://git.example.com/org/repo.git

# Azure Repos (Azure DevOps Services or Server)
npx skills add https://dev.azure.com/org/project/_git/repo
npx skills add https://dev.azure.com/org/project/_git/repo?path=/skills/web-design&version=GBmain

# Any git URL
npx skills add git@github.com:vercel-labs/agent-skills.git

# A website that publishes /.well-known/agent-skills/index.json (https:// is optional)
npx skills add example.com

# Local path
npx skills add ./my-local-skills
```

### Private Repositories

Use the same command for public and private repositories. The CLI uses the authentication already configured for the repository URL:

```bash
# GitHub shorthand or HTTPS (Git credential helper, GitHub CLI, then SSH fallback)
npx skills add acme/private-skills

# SSH on GitHub, GitLab, or another Git host
npx skills add git@github.com:acme/private-skills.git
npx skills add ssh://git@git.example.com/acme/private-skills.git

# HTTPS on any Git host (uses your configured Git credential helper)
npx skills add https://git.example.com/acme/private-skills.git
npx skills add https://dev.azure.com/org/project/_git/private-skills
```

For GitHub HTTPS and shorthand sources, `skills` first uses normal Git credentials. If that fails and GitHub CLI is authenticated, it tries `gh repo clone`, followed by SSH. It does not execute `gh auth token` or copy the stored GitHub CLI credential into the Node.js process.

For GitHub tree lookups, `skills` first tries the API anonymously, then an explicitly supplied environment token, then `gh api`. GitHub CLI applies its own stored authentication and returns only the API response; the credential is never printed to or read by `skills`. If API access still fails, update checks fall back to an authenticated Git clone.

`GITHUB_TOKEN` or `GH_TOKEN` can be set explicitly for GitHub API access, including private repository downloads and update checks. They are optional for installs when Git, GitHub CLI, or SSH authentication is already configured.

### Options

| Option                    | Description                                                                                                                                                 |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-g, --global`            | Install to user directory instead of project                                                                                                                |
| `-a, --agent <agents...>` | <!-- agent-names:start -->Target specific agents (e.g., `claude-code`, `codex`). See [Supported Agents](agents.md#supported-agents)<!-- agent-names:end --> |
| `-s, --skill <skills...>` | Install skills by name or glob pattern (use `'*'` for all skills)                                                                                           |
| `-l, --list`              | List available skills without installing                                                                                                                    |
| `--copy`                  | Copy files instead of symlinking to agent directories                                                                                                       |
| `--rename <name>`         | Install the one selected skill under a new name (see [Renaming a skill](#renaming-a-skill))                                                                 |
| `-y, --yes`               | Skip all confirmation prompts                                                                                                                               |
| `--all`                   | Install all skills to all agents without prompts                                                                                                            |
| `-q, --quiet`             | Suppress informational output                                                                                                                               |
| `--exclude <skills...>`   | Skip skill names or glob patterns, even when selected by `--skill` or `--all`                                                                               |
| `--bypass-audit`          | Skip skills.sh security audit checks                                                                                                                        |
| `--gitignore`             | Add project-scoped installed skill paths to `.gitignore` (skips target folders already ignored)                                                             |
| `--no-gitignore`          | Do not modify `.gitignore` (overrides `gitignore: always` in config)                                                                                        |

`--exclude` accepts comma-separated entries and can be repeated. Use
`--exclude 'draft-one\,two'` to skip the literal name `draft-one,two`.
Both `--skill` and `--exclude` use Node's glob syntax. To match a comma inside a
glob alternative, use a quoted extglob such as `'draft-@(one,two|three)'`, which
matches `draft-one,two` and `draft-three`. You can also set persistent exclusions
with `exclude` in `skills.config.yaml` or `~/.config/skills/config.yaml`; CLI
`--exclude` patterns are unioned with configured `exclude` patterns (while local
config overrides global config per key). Pass `--no-config` to ignore config
exclusions for a single run.

### Examples

```bash
# List skills in a repository
npx skills add vercel-labs/agent-skills --list

# Install specific skills
npx skills add vercel-labs/agent-skills --skill frontend-design --skill skill-creator

# Install a skill with spaces in the name (must be quoted)
npx skills add owner/repo --skill "Convex Best Practices"

# Install matching skills (quote patterns to prevent shell expansion)
npx skills add owner/repo --skill 'core-*'

# Install to specific agents
npx skills add vercel-labs/agent-skills -a claude-code -a opencode

# Non-interactive installation (CI/CD friendly)
npx skills add vercel-labs/agent-skills --skill frontend-design -g -a claude-code -y

# Install all skills from a repo to all agents
npx skills add vercel-labs/agent-skills --all

# Install all skills to specific agents
npx skills add vercel-labs/agent-skills --skill '*' -a claude-code

# Install all skills except those whose names start with legacy-
npx skills add owner/repo --skill '*' --exclude 'legacy-*'

# Install specific skills to all agents
npx skills add vercel-labs/agent-skills --agent '*' --skill frontend-design

# Install from a direct SKILL.md or archive download URL
npx skills add https://example.com/download/my-skill
```

Direct download URLs are tried after well-known discovery. They may point to a single valid `SKILL.md` file or a `.zip`, `.tar`, `.tar.gz`, or `.tgz` archive; the URL does not need to include a file extension. Downloads are limited to 10 MiB, extracted content to 25 MiB, and archives to 1000 files by default. Override with `SKILLS_DOWNLOAD_MAX_BYTES`, `SKILLS_EXTRACT_MAX_BYTES`, and `SKILLS_EXTRACT_MAX_FILES` when you trust the source.

The lock file records a direct download as `sourceType: "download"` with its URL and the skill's path inside the download, so `skills update`, `skills check`, and restore can fetch it again. Notion installs are recorded the same way: a skill page by its page URL, and a pack as `notion://packs/<id>`, because the download URL from `ntn` expires. A URL with a query string or user info, such as a signed URL, is not recorded, because the lock is usually committed and those parts often hold credentials. To update such a skill, run `skills add` with a new URL.

### Renaming a skill

Two sources can publish skills with the same name, and installing the second one overwrites the first. Use `--rename` to install a skill under a name of your choice:

```bash
npx skills add vercel-labs/json-render --skill shadcn --rename json-render-shadcn
```

The new name is used for the skill folder, the lock file key, and the `name` field in the installed `SKILL.md`, so agents invoke the skill by the new name. The name must contain only lowercase letters, digits, `.`, `_`, and `-`. `--rename` works with one skill only: select it with `--skill` or `<source>@<skill>`.

The lock entry records the original name in `skillName`. `skills update`, `skills check`, `skills install`, and `skills sync` use it to find the skill in its source, and keep the new name. `skills list` shows the original name next to the source. To go back to the original name, remove the renamed skill and add it again without `--rename`.

### Installation Scope

| Scope       | Flag      | Location            | Use Case                                      |
| ----------- | --------- | ------------------- | --------------------------------------------- |
| **Project** | (default) | `./<agent>/skills/` | Committed with your project, shared with team |
| **Global**  | `-g`      | `~/<agent>/skills/` | Available across all projects                 |

### Installation Methods

When installing interactively, you can choose:

| Method                    | Description                                                                                 |
| ------------------------- | ------------------------------------------------------------------------------------------- |
| **Symlink** (Recommended) | Creates symlinks from each agent to a canonical copy. Single source of truth, easy updates. |
| **Copy**                  | Creates independent copies for each agent. Use when symlinks aren't supported.              |

## `skills use`

Generate a prompt for one skill, or start a supported coding agent interactively:

```bash
npx skills use vercel-labs/agent-skills@web-design-guidelines | claude
npx skills use vercel-labs/agent-skills --skill web-design-guidelines --agent claude-code
```

`skills use` resolves sources the same way as `skills add`, writes the selected skill files to a temporary directory, and prints only the generated prompt to stdout unless `--agent` is provided. With `--agent`, it starts one supported agent interactively with the generated prompt.

Before that, a skill from a public GitHub repository that the security audits on [skills.sh](https://skills.sh) flag is reported on stderr with finding details and direct review links, as `skills add` and `skills update` show. When `--agent` is used in an interactive terminal, `skills use` asks before starting the agent. Pass `--bypass-audit` (or set `DO_NOT_TRACK=1` / `DISABLE_TELEMETRY=1`) to skip security audit checks.

## `skills list`

List all installed skills. Similar to `npm ls`.

```bash
# List project installed skills
npx skills list

# List only global skills
npx skills ls -g

# Filter by specific agents
npx skills ls -a claude-code -a cursor
```

Project skills are compared with `skills-lock.json`. A skill whose files no longer match
the lock's content hash is marked `modified`. A skill with no lock entry is marked
`untracked`. A locked skill that is not on disk is listed under `Missing`. With
`--json`, each skill has a `status`: `tracked`, `modified`, `untracked`, or `missing`.

## `skills find`

Search for skills interactively or by keyword.

```bash
# Interactive search (fzf-style)
npx skills find

# Search by keyword
npx skills find typescript

# Search across every repository owned by an organization or user
npx skills find react --owner vercel
```

## `skills check`

Check installed skills for available updates without reinstalling them:

```bash
npx skills check
```

When a project skill from GitHub.com has changed and both commits are known, the check prints a
link to the repository diff between the installed and upstream revisions. This applies to HTTPS sources.

It also reports project skills whose installed files differ from the content hash in
`skills-lock.json` (`has local changes`). It exits with code 1 when any skill has an
update or local changes, so it can gate CI.

## `skills update`

```bash
# Update all skills (interactive scope prompt)
npx skills update

# Update a single skill by name
npx skills update my-skill

# Update multiple specific skills
npx skills update frontend-design web-design-guidelines

# Update only global or project skills
npx skills update -g
npx skills update -p

# Non-interactive (auto-detects scope: project if in a project, else global)
npx skills update -y

# Also install newly discovered skills from tracked Git sources
npx skills update -p -y --discover
```

| Option          | Description                                                               |
| --------------- | ------------------------------------------------------------------------- |
| `-g, --global`  | Only update global skills                                                 |
| `-p, --project` | Only update project skills                                                |
| `-y, --yes`     | Skip scope prompt (auto-detect: project if in a project dir, else global) |
| `--source`      | Only check or update skills from this lock source (`owner/repo` or URL)   |
| `--prune`       | Remove verified, unchanged project skills deleted upstream                |
| `--discover`    | Install new skills from tracked Git sources                               |
| `--bypass-audit`| Skip skills.sh security audit checks                                      |
| `[skills...]`   | Update specific skills by name instead of all                             |

`--discover` uses the regular `add` search to find new skills in tracked Git sources at their
recorded refs. It skips internal skills, ambiguous names, and existing install paths, and uses the
same target selection as `update`.
With positional skill names, only their tracked sources are scanned. Well-known sources keep
showing their existing installation suggestion; direct downloads are not scanned.
`skills check` remains read-only.

A skill installed from a direct download is downloaded again and reinstalled when its content hash differs from the lock, or when its folder is missing.

Before reinstalling, `skills update` checks each update from a public GitHub repository against the security audits on [skills.sh](https://skills.sh). When they flag it (medium risk or higher, Socket alerts, or a warn/fail status), it shows the finding details and review links and asks before installing that skill. With `-y`, or without a terminal, it installs the update and shows the warning. Pass `--bypass-audit` (or set `DO_NOT_TRACK=1` / `DISABLE_TELEMETRY=1`) to skip these audit checks.

Run `npx skills update -p -y --prune` to remove verified, unchanged project skills deleted upstream.
The option only removes project skills when the original Git commit is available and every
installed copy matches its original files exactly. It keeps modified or unverifiable skills and
reports why. Global skills are kept because the global lock does not provide a comparable
installed-content hash. `skills check` remains read-only.

## `skills init`

```bash
# Create SKILL.md in current directory
npx skills init

# Create a new skill in a subdirectory
npx skills init my-skill
```

## `skills remove`

Remove installed skills from agents.

```bash
# Remove interactively (select from installed skills)
npx skills remove

# Remove all skills from an exact lock source
npx skills remove owner/repo

# Remove specific skill by name
npx skills remove web-design-guidelines

# Remove multiple skills
npx skills remove frontend-design web-design-guidelines

# Remove from global scope
npx skills remove --global web-design-guidelines

# Remove from specific agents only
npx skills remove --agent claude-code cursor my-skill

# Remove all lock-tracked skills without confirmation
npx skills remove --all

# Remove all skills from a specific agent
npx skills remove --skill '*' -a cursor

# Remove a specific skill from all agents
npx skills remove my-skill --agent '*'

# Use 'rm' alias
npx skills rm my-skill
```

| Option         | Description                                      |
| -------------- | ------------------------------------------------ |
| `-g, --global` | Remove from global scope (~/) instead of project |
| `-a, --agent`  | Remove from specific agents (use `'*'` for all)  |
| `-s, --skill`  | Specify skills to remove (use `'*'` for all)     |
| `-y, --yes`    | Skip confirmation prompts                        |
| `--all`        | Shorthand for `--skill '*' --agent '*' -y`       |
| `-q, --quiet`  | Suppress informational output                    |

`--all` (and `--skill '*'`) only removes skills recorded in the lock file
(`skills-lock.json` for a project, the global lock with `-g`). Skill folders
the lock does not track, such as skills you wrote by hand, are listed as
skipped and never deleted. To remove one of them, name it:
`npx skills remove my-skill`.

<a id="skills-sync"></a>

## `skills sync`

Sync skills from npm packages and `package.json` declarations. Before 1.9 this
command was `skills experimental_sync`, which remains supported as an alias.

Install a package that ships skills, then sync them into your project:

```bash
npm install -D skills agent-browser
npx skills sync -y
```

Sync reads installed dependencies declared in your project's `package.json`, including
`dependencies`, `devDependencies`, `optionalDependencies`, and `peerDependencies`.
It discovers a package's root `SKILL.md`, `skills/<name>/SKILL.md`, or
`dist/skills/<name>/SKILL.md` and links each skill into `.agents/skills/` and the
selected agent directories. The linked skill updates with the installed package.
Use `--copy` to copy files instead; copies require another sync after a package update.

The `.agents/skills/` directory is the shared location. Selecting Claude Code also
creates links under `.claude/skills/` pointing to the shared skills:

```bash
npx skills sync -a claude-code -y
```

Outside an agent, sync detects installed agents. When run inside a coding agent,
it targets that agent automatically unless you pass `-a` to select others.

Already downloaded remote skills are reused to create missing agent links without
fetching their source again. Packaged skills are relinked on every run.

To run sync after dependency installation, add a `prepare` script:

```json
{
  "scripts": {
    "prepare": "skills sync -y"
  }
}
```

The project and its dependencies can also declare a `skills` array in `package.json`:

```json
{
  "skills": ["npm:agent-browser", "vercel-labs/agent-skills@web-design-guidelines"]
}
```

An `npm:` entry references skills in an installed package. Other entries reference
Git sources and are fetched into the project. Pin a Git ref when you need reproducible
remote content. A package can publish this array as a shareable skill pack.
See the [field specification](https://github.com/antfu/skills-npm/blob/main/SPEC.md)
and [RFC](https://github.com/vercel-labs/skills/issues/2323) for the full proposal.

Sync tracks its skills in `skills-lock.json`, removes skills that are no longer
provided, and preserves skills installed separately with `skills add`.

When two skills share a name, sync applies these rules in order:

1. A skill installed with `skills add` is never shadowed, and a directory or link
   that sync did not create is never replaced.
2. A skill shipped by a direct dependency beats one from a transitive package, and a
   shipped skill beats one requested from a Git source.
3. Two packages at the same level shipping the same skill name install neither.
   Pick one with `--exclude <package>#<skill>`.

| Option                    | Description                                                 |
| ------------------------- | ----------------------------------------------------------- |
| `-a, --agent <agents...>` | Select agent directories                                    |
| `-y, --yes`               | Skip confirmation prompts                                   |
| `--dry-run`               | Show the plan without installing or removing skills         |
| `--copy`                  | Copy packaged skills instead of linking them                |
| `--no-cleanup`            | Keep skills that are no longer provided                     |
| `--no-remote`             | Skip installing and removing remote skills                  |
| `--include <patterns...>` | Include skills by package or `package#skill` pattern        |
| `--exclude <patterns...>` | Exclude skills by package or `package#skill` pattern        |
| `-r, --recursive`         | Also read dependencies of workspace packages                                     |
| `--frozen-lockfile`       | Fail instead of changing `skills-lock.json` (default in CI)                      |
| `--no-frozen-lockfile`    | Allow `skills-lock.json` to change in CI                                         |
| `--gitignore [mode]`      | Manage `.gitignore` for synced skills: `auto`, `always`, `never` (default `auto`) |
| `--no-gitignore`          | Do not modify `.gitignore`                                                       |

The include/exclude filters apply to both packaged and remote skills. For remote
skills, the package pattern matches the package declaring the entry (`.` for the
project's own field). Eve always receives copies because it rewrites skill frontmatter.

By default (`--gitignore auto`), sync maintains a `# skills:start` / `# skills:end`
section in `.gitignore` with the vendored skill paths when running inside a Git
repository or when `.gitignore` already exists. If a target folder (such as
`.agents/skills/` or `.claude/skills/`) is already ignored by existing `.gitignore`
rules, sync skips appending entries under it. Stale entries are removed when synced
skills are pruned, while existing entries for other agents remain intact for active
skills so teammates using different agents do not conflict. Pass `--gitignore` (or
`--gitignore always`) to manage `.gitignore` even outside a Git repository, or
`--no-gitignore` (`--gitignore never`) to leave `.gitignore` untouched. You can
also configure the default in `skills.config.yaml` via `gitignore: auto | always | false`
(with `gitignore: always` also enabling automatic `.gitignore` updates for
project-scoped `skills add`). Under `--frozen-lockfile`, `auto` mode leaves
`.gitignore` unchanged.

With `--frozen-lockfile`, sync installs only what `skills-lock.json` already records.
It exits with code 1 and changes nothing when a packaged skill is missing from the
lock, its content or package version differs, a locked skill is no longer provided
by any dependency, or a remote `skills` entry resolves to different content. This is
the default when a CI environment variable such as `CI` or `GITHUB_ACTIONS` is set;
pass `--no-frozen-lockfile` to update the lock from CI.

A remote skill is fetched at the `commit` its lock entry records, so a frozen sync
still passes after the source repository changes. An entry with no `commit`, such as
one from a version 1 lock, is fetched at the latest commit on its ref instead. To add
the `commit`, run `skills update -p` once with skills 1.9.0 or later. Older versions
update the hash but leave the `commit` out. Review the lock diff: each remote entry
should now have a `commit`, and `computedHash` may change too if the source moved on
since the lock was written. Then check the new lock with a frozen sync in a clean
checkout, using a release that includes the frozen sync fix. Releases without it, such as
1.9.0, ignore the recorded `commit` in frozen sync and fetch the latest commit on the ref,
so the check can fail when the source moves on.
Sync without `--frozen-lockfile` does not add the `commit` for a skill that
is already installed, because it leaves installed remote skills as they are.

<a id="skills-install"></a>

## `skills install`

Restore skills from the project lock file:

```bash
npx skills install
```

`skills i` is an alias. With a source, `skills install` behaves like `skills add`.
Before 1.9 this command was `skills experimental_install`, which remains supported
as an alias.

Restore supported sources recorded in `skills-lock.json` into `.agents/skills/` and
link them into agent directories. Skills already in `.agents/skills/` whose files match
the lock's content hash are left as they are and only get the agent links they are
missing. Skills whose files differ are restored from their source. Pass `--force` to
reinstall every skill.
Entries from npm packages are synced from the dependencies already on disk, so
install your npm dependencies before restoring. This command does not install
npm packages.

Restore never prompts. It links to the agents given with `--agent`; without it, to
the agents last selected with `skills add`; otherwise to the agents detected on this
machine. With none of these, only `.agents/skills/` is filled. Skills recorded with
`installMode: "copy"` are copied into each agent directory instead of linked.

| Option                    | Description                                                 |
| ------------------------- | ----------------------------------------------------------- |
| `-a, --agent <agents...>` | Link to these agents (use `'*'` for all)                    |
| `--dry-run`               | Show what would be restored without installing anything     |
| `--frozen-lockfile`       | Fail instead of changing `skills-lock.json` (default in CI) |
| `--no-frozen-lockfile`    | Allow `skills-lock.json` to change in CI                    |
| `--force`                 | Reinstall skills that are already in `.agents/skills/`      |

With `--frozen-lockfile`, every restored skill must match the content hash recorded
in `skills-lock.json`, and so must every skill that is skipped because it is already
installed. An entry with no hash is an error. A version 1 lock produces one when the skill was
not installed, or when its files did not match the version 1 hash. A source whose skills differ is skipped entirely, the lock is
left untouched, and the command exits with code 1. A missing or empty lock is also
an error. This is the default in CI; pass `--no-frozen-lockfile` to refresh the lock
from CI instead.

## `skills config`

View, edit, and validate local (`./skills.config.yaml`) and global (`$XDG_CONFIG_HOME/skills/config.yaml`, fallback `~/.config/skills/config.yaml`) YAML configuration.

Precedence is: `CLI flags > Env vars > Local config > Global config > Defaults`.

Write/edit subcommands target local `./skills.config.yaml` by default; pass `-g` / `--global` to target the global config (mirroring `git config`). Global-only keys (`scope`, `telemetry`, `audit`) are ignored with a warning if placed in local config.

```bash
# Show effective merged config with source origin (local / global / env / default)
npx skills config
npx skills config list [--local | --global] [--json]

# Read one key (dot-notation for nested keys)
npx skills config get mode
npx skills config get agents.default

# Write or remove keys (preserves YAML comments)
npx skills config set mode copy
npx skills config set -g scope global
npx skills config set gitignore always
npx skills config set exclude 'legacy-*' experimental
npx skills config set -g audit.exclude acme-org/internal-skills
npx skills config set agents.default claude-code codex
npx skills config set wellKnown.maxIndexSize 8MiB
npx skills config unset mode

# Create a starter file, open in $VISUAL/$EDITOR, print paths, or validate strictly
npx skills config init [--local | -g]
npx skills config edit [--local | -g]
npx skills config path [--local | -g]
npx skills config validate [--local | -g]
```

Pass `--no-config` (or set `SKILLS_NO_CONFIG=1`) to ignore config files for a single run, or set `SKILLS_CONFIG=<path>` to load one explicit YAML config file.

