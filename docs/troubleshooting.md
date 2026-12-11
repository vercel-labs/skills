# Troubleshooting and configuration

[Back to the README](../README.md)

## Troubleshooting

### "No skills found"

Ensure the repository contains valid `SKILL.md` files with both `name` and `description` in the frontmatter.

### Skill not loading in agent

- Verify the skill was installed to the correct path
- Check the agent's documentation for skill loading requirements
- Ensure the `SKILL.md` frontmatter is valid YAML

### Permission errors

Ensure you have write access to the target directory.

### Well-known index too large

Well-known `index.json` responses are capped at 1 MiB by default. To raise the limit (up to 64 MiB), set `wellKnown.maxIndexSize` in local or global YAML config:

```bash
npx skills config set wellKnown.maxIndexSize 8MiB
```

## Environment Variables

| Variable                  | Description                                                                |
| ------------------------- | -------------------------------------------------------------------------- |
| `INSTALL_INTERNAL_SKILLS` | Set to `1` or `true` to show and install skills marked as `internal: true` |
| `SKILLS_CONFIG`           | Load a single explicit YAML config file instead of local/global discovery  |
| `SKILLS_NO_CONFIG`        | Set to `1` or `true` to ignore all YAML config files                       |
| `DISABLE_TELEMETRY`       | Set to disable anonymous usage telemetry                                   |
| `DO_NOT_TRACK`            | Alternative way to disable telemetry                                       |
| `GITHUB_TOKEN`            | Optional explicit token for authenticated GitHub API requests              |
| `GH_TOKEN`                | Fallback explicit token for authenticated GitHub API requests              |

```bash
# Install internal skills
INSTALL_INTERNAL_SKILLS=1 npx skills add vercel-labs/agent-skills --list
```

## Git Submodules

Git submodules of a cloned skill repository are initialized only when they live on the same host
as the repository. Others are skipped with a `SKILLS_SUBMODULE_OTHER_HOST` warning, because an
untrusted `.gitmodules` could otherwise make Git connect to any host with your SSH keys or
credential helpers.

To allow cloning submodules on other hosts from repositories you trust, set `git.submodules: all` in
your global configuration (`~/.config/skills/config.yaml`):

```bash
npx skills config set -g git.submodules all
```

`git` is global-only and is ignored if placed in a project's `skills.config.yaml`.

## Telemetry

This CLI collects anonymous usage data to help improve the tool. No personal information is collected.

GitHub repository and skill identifiers are sent only for repositories that GitHub positively confirms are public. Other remote source types may include source and skill identifiers in install telemetry because their visibility cannot be checked through GitHub. Security-audit requests remain limited to confirmed-public GitHub repositories. Set `DISABLE_TELEMETRY=1` or `DO_NOT_TRACK=1` to disable both entirely.
