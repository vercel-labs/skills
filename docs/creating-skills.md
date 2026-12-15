# Creating skills

[README](../README.md)

Run `npx skills init my-skill` to scaffold a skill directory containing a `SKILL.md` file with YAML frontmatter:

```markdown
---
name: my-skill
description: What this skill does and when to use it
---

# My Skill

Instructions for the agent when this skill activates.

## When to Use

Scenarios where the agent should load this skill.

## Steps

1. First step
2. Second step
```

## Frontmatter

### Required Fields

- `name`: Unique lowercase identifier (hyphens allowed).
- `description`: What the skill does and when to use it.

### Optional Fields

- `metadata.internal`: Set to `true` (or `"true"` / `"1"` for string-valued metadata) to hide work-in-progress or internal skills from default discovery. Set `INSTALL_INTERNAL_SKILLS=1` to show and install them.

```markdown
---
name: my-internal-skill
description: Internal skill hidden by default
metadata:
  internal: true
---
```

### Same-source skill dependencies

Use `metadata.dependencies` to install required skills alongside a selected skill:

```yaml
metadata:
  dependencies: "video-tools text-overlay"
```

`npx skills add owner/collection --skill video-workflow` installs that skill and
its transitive dependencies. This is a CLI extension, not a standard Agent Skills
field. Names must match exactly, separated by whitespace; an empty string means
none. Paths, URLs and version constraints are not supported.

The value is a string rather than a YAML list because the
[Agent Skills specification](https://agentskills.io/specification#metadata-field)
defines `metadata` as a map from string keys to string values. Spaces separate
the names, as in the spec's `allowed-tools` field; spec-compliant skill names
cannot contain spaces. A YAML list is rejected.

Git sources resolve from one checkout at the requested reference, including
siblings outside a selected subpath. Local sources stay inside the supplied
directory: pass the collection container with `--skill` to include siblings.
Explicit dependencies may name internal skills. Invalid declarations, missing or
ambiguous names, cycles, escaping paths and destination collisions fail before
writing the request. Unselected declarations and `--list` are not validated.

Git sync resolves dependencies before confirmation and respects protected
installations; an installed closure remains an offline no-op. Dependencies use
normal lock entries and existing update/restore commands. Removing a consumer
does not remove dependencies. npm packages, well-known sources and independent
downloads reject nonempty requirements. Top-level `depends` is not interpreted.

## Skill Discovery

`skills` walks each container directory below up to 3 levels deep, covering flat (`skills/<name>/SKILL.md`) and 1- or 2-level catalog layouts (`skills/<category>/<name>/SKILL.md`, `skills/<category>/<category>/<name>/SKILL.md`). A shallower `SKILL.md` shadows nested ones. Pass `--full-depth` to search outside container directories (such as `examples/` or `tests/`). Passing a container path (`npx skills add ./skills`) walks it with the same depth rules. When standard locations yield no skills, `skills` runs a recursive fallback search.

<!-- skill-discovery:start -->
- Root directory (if it contains `SKILL.md`)
- `skills/`
- `skills/.curated/`
- `skills/.experimental/`
- `skills/.system/`
- `.aider-desk/skills/`
- `.agents/skills/`
- `data/skills/`
- `.autohand/skills/`
- `.augment/skills/`
- `.bob/skills/`
- `.claude/skills/`
- `.codeartsdoer/skills/`
- `.codebuddy/skills/`
- `.codemaker/skills/`
- `.codestudio/skills/`
- `.commandcode/skills/`
- `.continue/skills/`
- `.cortex/skills/`
- `.crush/skills/`
- `.devin/skills/`
- `agent/skills/`
- `.forge/skills/`
- `.grok/skills/`
- `.hermes/skills/`
- `.inferencesh/skills/`
- `.jazz/skills/`
- `.junie/skills/`
- `.iflow/skills/`
- `.kimchi/skills/`
- `.kiro/skills/`
- `.kode/skills/`
- `.lingma/skills/`
- `.mcpjam/skills/`
- `.minimax/skills/`
- `.vibe/skills/`
- `.moxby/skills/`
- `.mux/skills/`
- `.openhands/skills/`
- `.ona/skills/`
- `.posit/assistant/skills/`
- `.qoder/skills/`
- `.qwen/skills/`
- `.reasonix/skills/`
- `.rovodev/skills/`
- `.roo/skills/`
- `.tabnine/agent/skills/`
- `.terramind/skills/`
- `.tinycloud/skills/`
- `.trae/skills/`
- `.windsurf/skills/`
- `.zcode/skills/`
- `.zencoder/skills/`
- `.neovate/skills/`
- `.pochi/skills/`
- `.adal/skills/`
<!-- skill-discovery:end -->

## Plugin Manifest Discovery

`skills` reads skills declared in `.claude-plugin/marketplace.json` or `.claude-plugin/plugin.json` for [Claude Code plugin marketplace](https://code.claude.com/docs/en/plugin-marketplaces) compatibility. Manifest paths resolve at their declared depth without the 3-level container cap:

```json
// .claude-plugin/marketplace.json
{
  "metadata": { "pluginRoot": "./plugins" },
  "plugins": [
    {
      "name": "my-plugin",
      "source": "my-plugin",
      "skills": ["./skills/review", "./skills/test"]
    }
  ]
}
```

## Custom Discovery Paths

List extra container directories in `skills.sh.json` at the repository root:

```json
{
  "$schema": "https://skills.sh/schemas/skills.sh.schema.json",
  "paths": ["./tools/skills"]
}
```

Each entry must start with `./` and point to a repository subdirectory (`skills` ignores other entries and the repository root). `skills` walks these directories up to 3 levels deep alongside standard locations. When two skills share a name, the first match wins.
