
# skills

npx skills add vercel-labs/skills --skill find-skills


CLI for the open agent skills ecosystem. Discover reusable agent instructions at [skills.sh](https://skills.sh).

<!-- agent-list:start -->
Supports **OpenCode**, **Claude Code**, **Codex**, **Cursor**, and [74 more](docs/agents.md).
<!-- agent-list:end -->

<p>
  <a href="https://vercel.com/labs#labs-products"><img alt="Vercel Labs Product" src="https://img.shields.io/badge/LABS-PRODUCT-0a0a0a.svg?style=for-the-badge&amp;logo=Vercel&amp;labelColor=000000" height="28"></a>
  <a href="https://www.npmjs.com/package/skills"><img alt="npm version: skills" src="https://img.shields.io/npm/v/skills.svg?style=for-the-badge&amp;labelColor=000000" height="28"></a>
  <a href="https://github.com/vercel-labs/skills/blob/main/LICENSE"><img alt="License: MIT" src="https://img.shields.io/github/license/vercel-labs/skills.svg?style=for-the-badge&amp;labelColor=000000" height="28"></a>
  <a href="https://www.npmjs.com/package/skills"><img alt="npm downloads per month: skills" src="https://img.shields.io/npm/dm/skills.svg?style=for-the-badge&amp;labelColor=000000&amp;label=npm%20downloads" height="28"></a>
  <a href="https://skills.sh/vercel-labs/skills"><img alt="skills.sh" src="https://skills.sh/b/vercel-labs/skills?style=for-the-badge" height="28"></a>
</p>

## Quick Start

Requires Node.js >= 22.20. Install to the current project by default; pass `-g` for user-wide installs:

```bash
# Add skills from a repo (interactive)
npx skills add vercel-labs/agent-skills

# Target one skill and agent
npx skills add vercel-labs/agent-skills --skill web-design-guidelines -a claude-code

# Search skills.sh
npx skills find

# Run one skill without installing (omit --agent to print the prompt)
npx skills use vercel-labs/agent-skills@web-design-guidelines --agent claude-code

# Sync skills bundled in npm dependencies and package.json
npx skills sync -y

# Restore project skills from skills-lock.json
npx skills install

# Scaffold a new SKILL.md
npx skills init my-skill
```

## Commands

| Command | Description |
| --- | --- |
| [`npx skills add <source>`](docs/commands.md#skills-add) | Install skills from git repos, URLs, or local paths |
| [`npx skills find [query]`](docs/commands.md#skills-find) | Search for skills |
| [`npx skills install`](docs/commands.md#skills-install) | Restore skills from `skills-lock.json` |
| [`npx skills sync`](docs/commands.md#skills-sync) | Sync skills from npm packages and `package.json` |
| [`npx skills list`](docs/commands.md#skills-list) | List installed skills |
| [`npx skills use <source>@<skill>`](docs/commands.md#skills-use) | Run one skill without installing |
| [`npx skills check`](docs/commands.md#skills-check) | Check for updates and local changes |
| [`npx skills update [skills...]`](docs/commands.md#skills-update) | Update installed skills |
| [`npx skills remove [skills...]`](docs/commands.md#skills-remove) | Remove installed skills |
| [`npx skills init [name]`](docs/commands.md#skills-init) | Create a `SKILL.md` template |
| [`npx skills config`](docs/commands.md#skills-config) | View, edit, and validate YAML config |

Run `npx skills --help` or read the [CLI reference](docs/commands.md) for all flags and source formats.

## Lock File Content Hash

`skills-lock.json` (version 2) stores a `computedHash` for each project skill over the files installed into `.agents/skills/<name>`. `list`, `check`, and `install --frozen-lockfile` compare it against disk. External tools can reproduce it:

1. Collect every file in the skill folder, skipping `metadata.json`, `.git`, `__pycache__`, and `__pypackages__`. Follow symlinks to files or folders; skip broken symlinks, loops, symlinks into `.git`, and symlinks outside the limit (repo root for `github`, `gitlab`, and `git` sources; skill folder for local paths).
2. Normalize each file path relative to the skill folder with `/` separators.
3. Replace CRLF with LF in text files (files without a NUL byte). Leave binary files unchanged.
4. Sort files by raw UTF-8 path bytes (no locale-aware sort).
5. Feed `path`, NUL, decimal ASCII byte length (after step 3), NUL, and file content for each file into one SHA-256 digest.
6. Format the digest as lowercase hex.

Test vectors:

| Files | `computedHash` |
| --- | --- |
| none | `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855` |
| `SKILL.md` = `# hi\n` | `93c36952d8843b33e68ae970ebabcc03e1687c9bb0dd1ecaf357060318952f55` |
| `SKILL.md` = `a\n`, `docs/b.md` = `b\n` | `b22c4d22aa319d2924312fa18fcbfedc88fa89c74dbd8f298c683e1caf7b7f24` |

The last vector equals `printf 'SKILL.md\0002\000a\ndocs/b.md\0002\000b\n' | sha256sum`.

Git entries also store `commit`. `skills install` (with or without `--frozen-lockfile`) and `skills sync --frozen-lockfile` fetch that commit instead of the latest commit on `ref`, keeping `computedHash` stable after upstream changes. `skills update` advances `commit` and backfills it on older entries. The Git host must support fetching commits by SHA (GitHub and GitLab do).

Skills installed with `--rename` hash the installed copy (whose `SKILL.md` frontmatter holds the new `name`), so the hash differs from upstream.

Reading a v1 lock upgrades it offline: installed skills matching their v1 hash receive a computed v2 hash; other entries receive an empty hash until `skills install` refetches them (`--frozen-lockfile` fails until then).

## Documentation

- [CLI reference](docs/commands.md): source formats, flags, sync, restore, and config
- [Supported agents](docs/agents.md): agent IDs, skill directories, and feature matrix
- [Creating skills](docs/creating-skills.md): `SKILL.md` frontmatter, discovery paths, and plugin manifests
- [Troubleshooting and configuration](docs/troubleshooting.md): common fixes, env vars, submodules, and telemetry
- [Programmatic API](docs/api.md): library entry (`import { installSkills } from 'skills'`)

## Telemetry

`skills` sends anonymous usage telemetry. Set `DISABLE_TELEMETRY=1` or `DO_NOT_TRACK=1` to disable telemetry and security-audit requests. See [telemetry details](docs/troubleshooting.md#telemetry).

## Related Links

- [Skills Directory](https://skills.sh)
- [Agent Skills Specification](https://agentskills.io)
- [Vercel Agent Skills](https://github.com/vercel-labs/agent-skills)

## License

[MIT License](LICENSE).
