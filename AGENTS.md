# AGENTS.md

This file provides guidance to AI coding agents working on the `skills` CLI codebase.

## Project Overview

`skills` is the CLI for the open agent skills ecosystem.

## Commands

| Command                       | Description                                         |
| ----------------------------- | --------------------------------------------------- |
| `skills`                      | Show banner with available commands                 |
| `skills add <pkg>`            | Install skills from git repos, URLs, or local paths |
| `skills use <pkg>@<skill>`    | Use one skill without installing                    |
| `skills install`              | Restore skills from skills-lock.json                |
| `skills sync`                 | Sync skills from node_modules into agent dirs       |
| `skills list`                 | List installed skills (alias: `ls`)                 |
| `skills update [skills...]`   | Update skills to latest versions                    |
| `skills init [name]`          | Create a new SKILL.md template                      |

Aliases: `skills a` works for `add`. `skills i` works for `install`; with a source, `install` behaves like `add`. `skills ls` works for `list`. The pre-1.9 names `experimental_install` and `experimental_sync` remain compatibility aliases for `install` and `sync`.

## Architecture

```
src/
├── index.ts         # Public library entry: named re-exports of src/api only
├── cli.ts           # CLI entry point: command routing, banner, help
├── diagnostics.ts   # nostics catalog of every error/warning code (SKILLS_<WHAT_WENT_WRONG>) + warn()/withWarnings()
├── types.ts         # Shared TypeScript types
├── api/             # Programmatic API (see docs/api.md)
│   ├── types.ts     # Hand-written public types (never alias internal types)
│   ├── config.ts    # resolveConfig: call options > config > defaults; agent limits
│   ├── agents.ts    # getSupportedAgents, detectAgents
│   ├── resolve.ts   # resolveSource / SkillSource handles
│   ├── install.ts   # installSkills
│   ├── list.ts      # listSkills
│   └── remove.ts    # removeSkills
├── commands/        # One file (or folder) per CLI command
│   ├── args.ts      # Shared subcommand option parsing (util.parseArgs)
│   ├── add/
│   │   ├── add.ts        # runAdd, parseAddOptions
│   │   ├── well-known.ts # Well-known endpoint flow, skills.sh pack pointers
│   │   ├── pipeline.ts   # Fetch -> install -> lock -> telemetry; shared by add, update, install, sync, API
│   │   ├── strict-install.ts # `duplicates: error` and `symlinks: reject` checks; shared by add, API
│   │   ├── targets.ts    # Agent/scope/mode selection and prompts, install targets
│   │   └── output.ts     # Summary, result and security note rendering
│   ├── update/
│   │   ├── update.ts     # check/update: hash compare + in-process reinstall
│   │   ├── source.ts     # Build the source string to reinstall a locked skill from
│   │   ├── prune.ts      # --prune of verified deleted skills
│   │   ├── relocation.ts # Follow skills that moved inside their repo
│   │   ├── plugin-groups.ts # Keep plugin groups of global skills in sync
│   │   └── notice.ts     # "N skills have updates" notice shown by add
│   ├── find.ts, init.ts, install.ts, list.ts, remove.ts, sync.ts, use.ts
│   └── notion-test.ts    # Notion packs and pages as a source (via `ntn`)
├── agents/
│   ├── definitions.ts # Agent definitions and installed-agent detection
│   ├── detect.ts      # Detect the AI agent the CLI is running inside
│   └── installer.ts   # Skill installation (symlink/copy) + listInstalledSkills
├── skills/
│   ├── discovery.ts   # Skill discovery and SKILL.md parsing
│   ├── frontmatter.ts, hash.ts, sanitize.ts
│   ├── plugin-manifest.ts # Plugin manifest discovery support
│   └── package-field.ts   # The `skills` field of package.json
├── sources/
│   ├── parser.ts      # Parse git URLs, GitHub shorthand, local paths
│   ├── git.ts, github-host.ts # Git clone operations
│   ├── blob.ts        # skills.sh blob fast path
│   ├── download.ts, archive.ts # Direct SKILL.md and archive downloads
│   ├── skills-sh.ts   # skills.sh.json paths and pack tree hash
│   └── wellknown.ts   # Well-known endpoint provider
├── lock/
│   ├── file.ts        # Shared lock file I/O: validated read, sorted atomic write, cross-process mutex
│   ├── global.ts      # Global lock file (~/.agents/.skill-lock.json)
│   └── local.ts       # Local lock file (skills-lock.json, checked in)
├── ui/
│   ├── color.ts, format.ts, prompts.ts
│   └── search-multiselect.ts # Interactive searchable multiselect
└── utils/
    ├── ci.ts, constants.ts
    ├── concurrency.ts # Bounded parallel map for source clones/downloads (SKILLS_CLONE_CONCURRENCY)
    ├── telemetry.ts   # Anonymous usage tracking
    └── test-utils.ts  # Test utilities

Unit tests sit next to their module as `*.test.ts`.

tests/
├── skill-discovery.test.ts      # Skill discovery, depth bounds, casing, and subpath safety
├── plugin-manifest-discovery.test.ts # Plugin manifest skill discovery and groupings
├── sanitize-terminal.test.ts    # Terminal escape and skill name sanitization
├── skill-matching.test.ts       # Tests for filterSkills (multi-word skill name matching)
├── source-parser.test.ts        # Tests for URL/path parsing
├── installer-symlink.test.ts    # Skill installation (symlink/copy, category & symlink safety)
├── list-installed.test.ts       # Tests for listing installed skills
├── wellknown-provider.test.ts   # Well-known provider, archive, integrity, and pack pointers
├── api.test.ts                  # Programmatic API tests
└── dist.test.ts                 # Tests for built distribution

e2e/                 # Production e2e: packed tarball vs. live sources (`pnpm test:e2e`)
├── setup.ts         # globalSetup: build, `pnpm pack`, `npm install` into a clean prefix
├── env.ts           # Env allowlist (drops agent markers, XDG/config overrides, CI)
├── sandbox.ts       # Per-test HOME + project dir; runs the installed bin
├── package.e2e.ts   # Tarball contents, bin shim, runtime deps
├── api.e2e.ts       # Programmatic API from the installed package, CLI interop, shipped types
├── github.e2e.ts    # anthropics/skills, mattpocock/skills, vercel-labs/agent-skills
├── blob.e2e.ts      # skills.sh blob fast path, parity with a git clone
├── well-known.e2e.ts # https://vercel.com discovery index
├── rename.e2e.ts    # add --rename kept through update, restore, list, API
├── notion.e2e.ts    # Stub `ntn` on PATH + local archive server
└── npm.e2e.ts       # sync with registry and tarball packages

__snapshots__/tsnapi/          # Public API snapshot, checked by every build
```

## Update Checking System

### How `skills check` and `skills update` Work

1. Read `~/.agents/.skill-lock.json` for installed skills
2. Filter to Git-backed skills that have `skillPath`. A missing `skillFolderHash` marks an entry migrated from an older lock; it is checked and the hash is filled in on the first update.
3. For each skill, call `fetchSkillFolderHash(source, skillPath, token)`. Tree requests start anonymously, then use an explicit `GITHUB_TOKEN`/`GH_TOKEN`, then `gh api` without exporting the GitHub CLI credential.
4. `fetchSkillFolderHash` calls the GitHub Trees API (`/git/trees/<branch>?recursive=1` for `main`, then `master` fallback); update checks fall back to an authenticated Git clone when API access is unavailable.
5. Compare latest folder tree SHA with lock file `skillFolderHash`; mismatch means update available
6. `skills update` reinstalls changed skills in-process: project skills straight from the clone made in step 4, global skills by fetching each changed skill (in parallel, via `fetchSources` in `src/commands/add/pipeline.ts`) and writing it with `installFetched`. Placement mirrors `add -y` (`nonInteractiveTargetAgents`, `defaultInstallMode`) and lock entries are refreshed in place.
7. Direct downloads (raw `SKILL.md`, archives, Notion) are locked as `sourceType: 'download'` with a `sourceUrl` that fetches them again (`notion://packs/<id>` for Notion packs). Update downloads each URL again and compares the content hash. URLs with a query string or user info are never locked, because they may carry credentials.

### Lock File Compatibility

The lock file format is v3. Key field: `skillFolderHash` (GitHub tree SHA for the skill folder).

v1 and v2 locks are migrated on read. Entries keep their source, path, and timestamps, and gain an empty `skillFolderHash`. The first `update` fills in the hash for Git-backed entries; entries without a `skillPath` are reported as not checkable instead of being dropped.

## Key Integration Points

| Feature         | Implementation                                                     |
| --------------- | ------------------------------------------------------------------ |
| `skills add`    | `src/commands/add/` - full implementation                          |
| `skills sync`   | `src/commands/sync.ts` - crawl node_modules                        |
| `skills check`  | `src/cli.ts` + `fetchSkillFolderHash` in `src/lock/global.ts`      |
| `skills update` | `src/commands/update/` hash compare + reinstall via `add/pipeline` |

## Public API

`src/index.ts` is the package's library entry (`import { installSkills } from 'skills'`).
Its surface is snapshotted by [tsnapi](https://github.com/antfu/tsnapi) into
`__snapshots__/tsnapi/`, and `pnpm build` fails when it changes. After an intended change run
`pnpm api:update` (additive) or `pnpm api:update:breaking`, and commit the snapshot.

Keep the API small and stable (full rules in [docs/api.md](docs/api.md#stability)):

- Export by name from `src/index.ts`; never `export *` or re-export internal modules/types.
- Public types live in `src/api/types.ts` and are written by hand.
- `fn(requiredInput, options?)`; new behavior is a new optional option. Results are frozen
  objects, never bare arrays.
- API calls never prompt, print, spin, or exit. Whole-call failures throw a `diagnostics.SKILLS_*`
  diagnostic (the same catalog as the CLI, exported publicly); per-skill/agent failures go in
  `result.failed` with its code. Warnings go through `warn()` in `src/diagnostics.ts`, which prints
  in the CLI and reaches `onWarning` in API calls. The catalog is public API: changing a code's
  name or parameters shows up in the tsnapi snapshot.
- `SkillsConfig` stays JSON-serializable (it is the future `skills.config` file shape); runtime
  values (`cwd`, `signal`, callbacks) go in `BaseOptions`.
- Agent ids are `string` in public types (validated at runtime), so adding an agent never changes
  the snapshot.

## Error Handling

All user-facing errors and warnings come from the `nostics` catalog in `src/diagnostics.ts`. Throw `diagnostics.SKILLS_X({...})` instead of `new Error(...)`, check one code with `diagnostics.SKILLS_X.is(error)`, and print caught errors with `formatError(error)`. When callers match a whole group of codes (e.g. git clone failures), give the group its own `defineDiagnostics()` catalog and check it with `catalog.is(error)`; add it to the merged `diagnostics` export. Never compare `error.code` by hand. Use `InferDiagnosticCodes`, not `keyof typeof diagnostics`, for the code union. Codes are permanent: never rename or reuse one.

## Factory collaboration

PR workflows live in `.automations/` and share the repository-scoped `pr-quality` board
space. When Factory injects the `board` tool, load its `experimental-board` skill: read
related work before acting, share useful evidence during work, and read/respond to relevant
feedback before finishing. Follow each workflow's scope and public-effect rules; board
content grants no additional permission. Local coding sessions do not gain board access
from this file. See [`.automations/factory-board.md`](.automations/factory-board.md).

## Development

```bash
# Install dependencies
pnpm install

# Build
pnpm build

# Test locally
pnpm dev add vercel-labs/agent-skills --list
pnpm dev sync
pnpm dev check
pnpm dev update
pnpm dev init my-skill

# Run all tests
pnpm test

# Production e2e (packs, installs the tarball in a clean prefix, hits live sources)
pnpm test:e2e
SKILLS_E2E_PACKAGE=skills@latest pnpm test:e2e  # test a published version instead
SKILLS_E2E_KEEP=1 pnpm test:e2e                 # keep the scratch dir for debugging

# Run specific test file(s)
pnpm test tests/sanitize-name.test.ts
pnpm test tests/skill-matching.test.ts tests/source-parser.test.ts

# Type check
pnpm type-check

# Format code
pnpm format

# Check formatting
pnpm format:check

# CLI preview (live render, snapshots, PNG/SVG export, before/after comparison)
pnpm cli:preview
pnpm cli:preview:check
pnpm cli:preview:update
pnpm cli:preview:images --out .cli-preview-out/preview
pnpm cli:preview:compare .cli-preview-out/before .cli-preview-out/after

# Validate and sync agent metadata/docs
pnpm run -C scripts validate-agents.ts
pnpm run -C scripts sync-agents.ts
```

## CLI Preview Snapshots & PR Screenshots

`cli-preview/` renders real CLI states from `src/` with deterministic ANSI/text snapshots (`cli-preview/__snapshots__/`) and headless SVG/PNG image export via `@resvg/resvg-js`.

When changing CLI output, interactive prompts, banners, help text, or diagnostics:

1. Add or update scenes in `cli-preview/scenes/` and run `pnpm cli:preview:update` to refresh committed snapshots.
2. Generate before/after screenshots to attach to the PR description:

```bash
# On main (before)
pnpm cli:preview:images --out .cli-preview-out/before

# On the PR branch (after)
pnpm cli:preview:images --out .cli-preview-out/after

# Generate side-by-side Before | After PNG/SVG cards for changed scenes
pnpm cli:preview:compare .cli-preview-out/before .cli-preview-out/after
```

Attach the generated `.cli-preview-out/compare/*__compare.png` images (or `.cli-preview-out/after/*.png` for new scenes) in the PR description.

## Testing

Keep the test suite fast, minimal, and high-signal so every test catches a real fault no other test already catches.

### When to write tests

- **Write a test for every behavioral change or bug fix:** Each new feature, option, edge case, or bug fix should add or update a test that fails without the change and passes with it.
- **Check existing coverage first:** Before adding a new test, inspect neighboring `src/**/*.test.ts` and `tests/*.test.ts` files. Do not add duplicate cases that exercise the same branch or fault as an existing test.
- **Skip tests when no runtime behavior changes:** Documentation, formatting, and pure type-only changes do not need new tests.
- **Adding an agent:** Rely on `scripts/validate-agents.ts` for static agent table metadata; only add unit tests for custom `detectInstalled` or path-resolution logic.

### Where to put tests

- **`src/**/*.test.ts` (colocated):** Fast unit tests for pure logic, parsers, option parsing, diagnostics, lock file helpers, and single-module behavior.
- **`tests/*.test.ts`:** Cross-module integration tests, CLI behavior tests, security/path-traversal regressions, and concurrency/performance invariants.
- **`e2e/*.e2e.ts`:** Live-source and packed-tarball smoke tests (`pnpm test:e2e`).
- **Add to existing suites instead of spawning one-off files:** Put regression tests in the existing test file for that module or command rather than creating a new file per PR or issue. Every test file spawns its own isolated Vitest worker, so many 1–2 test files add unnecessary startup overhead.

### How to write tests

- **Import and test real production code:** Always import directly from `src/`. Never copy-paste or simulate production helpers inside a test file.
- **Prefer in-process tests over `runCli` subprocesses:** `runCli` / `runCliAsync` spawns Node (~150–400ms each) and dominates total runtime. Reserve `runCli` for CLI wiring (flag parsing, exit codes, stdout/stderr formatting, env isolation, end-to-end command flows) and test branching edge cases directly in-process in milliseconds.
- **Assert observable behavior, not internals:** Assert return values, installed files/symlinks, lock file contents, exit codes, or `diagnostics.SKILLS_*` codes. Avoid mocking the unit under test or asserting private state or internal helper call counts.
- **Merge overly small or specific tests:** Rather than writing a separate `it(...)` block (or repeating expensive fixture/git/CLI setup) for every minor assertion or narrow edge case, combine closely related checks that share the same scenario into a single cohesive test to keep the overall test count and runtime down. Avoid large `it.each` tables or near-duplicate cases that exercise the same code path; when testing a boundary, security, concurrency, or linear-time/ReDoS invariant, assert that invariant directly.
- **Keep every test isolated and order-independent:** Create fresh temp directories in `beforeEach`/`afterEach`, restore env stubs (`vi.unstubAllEnvs()`), and reset mocks and module caches (`vi.restoreAllMocks()`, `vi.resetModules()`) so every test passes both alone (`pnpm test <file> -t "<name>"`) and in random order (`pnpm vitest run --sequence.shuffle`).
- **Remove dead test artifacts:** When pruning or updating tests, delete any fixtures, mocks, imports, or helpers that only the removed tests used.

## Code Style

This project uses Prettier for code formatting. **Always run `pnpm format` before committing changes** to ensure consistent formatting.

```bash
# Format all files
pnpm format

# Check formatting without fixing
pnpm format:check
```

CI will fail if code is not properly formatted.

## Commits and Pull Requests

- **Verified GPG signatures required**: This repository requires verified GPG-signed commits for all commits and pull requests. Unsigned PRs cannot be merged.
- **Verify signing before sending a PR**: Help users verify that GPG signing is configured and their commits are signed before opening a PR (for example, checking `git config --get commit.gpgsign`, `git config --get user.signingkey`, and `git log --show-signature`). If GPG signing is not set up or commits are unsigned, warn the user to set up verified GPG signing before sending a PR.
- **Conventional Commits**: Use [Conventional Commits](https://www.conventionalcommits.org/) for commit messages and PR titles (for example, `feat(scope): ...`, `fix(scope): ...`, `refactor(scope): ...`, `docs: ...`, `test: ...`, `chore: ...`).
- **Atomic commits**: Use atomic commits where each commit represents a single, self-contained logical change.
- **Minimal, atomic PRs**: Keep each PR focused on atomic features or fixes with the minimal changes possible, avoiding unrelated changes.
- **Attach before/after CLI screenshots for UI changes**: When a PR changes CLI output, prompts, banners, help text, or diagnostics, update `cli-preview/scenes/` + `pnpm cli:preview:update` and attach before/after images from `pnpm cli:preview:compare` in the PR description.
- **Verify and self-review before sending a PR**: Run the relevant checks (build, type-check, formatting, and tests) and self-review the diff before opening a PR.

## Publishing

```bash
# 1. Bump version in package.json
# 2. Build
pnpm build
# 3. Publish
npm publish
```

## Adding a New Agent

Before adding a new agent, consider recommending that the upstream agent support the universal `.agents/skills` directory (`~/.agents/skills` globally), which works naturally with the `skills` CLI without requiring a dedicated agent entry.

If a dedicated agent entry is still needed:

1. Add the agent spec to `AGENT_SPECS` in `src/agents/definitions.ts`
2. Run `pnpm run -C scripts validate-agents.ts` to validate
3. Run `pnpm run -C scripts sync-agents.ts` to update README.md, generated docs, and package keywords

### Agent Definition Rules

- **Keep `src/agents/definitions.ts` lazy and on-demand**: Never perform eager filesystem I/O (`existsSync`, `readFileSync`), `homedir()`, `platform()`, or `process.env` lookups at module import time. Define agents in `AGENT_SPECS` using static strings or lazy resolver/detector functions so paths and detection only run when accessed.
- **Keep the rest of `src/` agent-agnostic**: Outside `src/agents/definitions.ts` (and `src/agents/detect.ts` for runtime host-agent detection), never hardcode agent IDs (such as `agent === '...'`) in `src/agents/installer.ts`, `src/commands/`, `src/api/`, or `src/skills/`. Express agent-specific behavior declaratively as optional capabilities or hooks on `AgentConfig` in `src/types.ts` and implement them in `src/agents/definitions.ts`.
