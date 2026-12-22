# Troubleshooting and configuration

[README](../README.md)

## Troubleshooting

### "No skills found"

Verify the repository contains `SKILL.md` files with both `name` and `description` in YAML frontmatter.

### Skill not loading in agent

`skills add -a` selects the installation target. The agent loads and invokes the skill.

1. From your project directory, check both scopes for your agent. For Claude Code, run:

   ```bash
   npx skills list -p -a claude-code  # Project
   npx skills list -g -a claude-code  # Global
   ```

2. Check the listed path and the `name` and `description` in the YAML frontmatter of `SKILL.md`. Only rerun `skills add` with `-a claude-code` if the skill is missing from the intended scope. Include `-g` for a global install.
3. Once the files are in place, see [how Claude Code loads skills and how to invoke them](https://code.claude.com/docs/en/skills).

For one-time use without installing, see [`skills use`](commands.md#skills-use).

### Permission errors

Confirm write access to the target directory.

### Well-known index too large

`skills` caps well-known `index.json` responses at 1 MiB by default. Raise the limit up to 64 MiB with `wellKnown.maxIndexSize` in local or global YAML config:

```bash
npx skills config set wellKnown.maxIndexSize 8MiB
```

### Self-hosted Git servers

`skills` clones with your installed `git`, so your Git and SSH configuration applies, including per-host settings.

- **SSH on a custom port**: use `ssh://git@git.example.com:2222/team/skills.git`. In `git@git.example.com:2222/team/skills.git`, Git reads `2222` as part of the path and connects to port 22.
- **Private certificate authority for clones**: trust the CA for that host only, instead of turning verification off:

  ```bash
  git config --global http.https://git.example.com/.sslCAInfo /path/to/company-ca.pem
  # Windows with the schannel backend also needs:
  git config --global http.https://git.example.com/.schannelUseSSLCAInfo true
  ```

- **Private certificate authority for downloads**: well-known endpoints, direct `SKILL.md` and archive downloads, and API requests use Node.js, which ignores Git settings. Set `NODE_EXTRA_CA_CERTS=/path/to/company-ca.pem`, or `NODE_OPTIONS=--use-system-ca` to trust the operating system's certificate store.

## Environment Variables

| Variable | Description |
| --- | --- |
| `INSTALL_INTERNAL_SKILLS` | Set to `1` or `true` to show and install `internal: true` skills |
| `SKILLS_CONFIG` | Load one YAML config file instead of local/global discovery |
| `SKILLS_NO_CONFIG` | Set to `1` or `true` to ignore all YAML config files |
| `DISABLE_TELEMETRY` | Disable anonymous usage telemetry and security audits |
| `DO_NOT_TRACK` | Alternative flag to disable telemetry and security audits |
| `GITHUB_TOKEN` | Optional token for authenticated GitHub API requests and HTTPS clones |
| `GH_TOKEN` | Fallback token for authenticated GitHub API requests and HTTPS clones |
| `GITLAB_TOKEN` | Optional token for authenticated GitLab HTTPS clones (`gitlab.com` or `CI_SERVER_URL`) |
| `CI_JOB_TOKEN` | Fallback GitLab CI job token for authenticated HTTPS clones (`gitlab.com` or `CI_SERVER_URL`) |

```bash
INSTALL_INTERNAL_SKILLS=1 npx skills add vercel-labs/agent-skills --list
```

## Git Submodules

`skills` initializes submodules in a cloned repository on the same host only. It skips cross-host submodules with a `SKILLS_SUBMODULE_OTHER_HOST` warning so an untrusted `.gitmodules` cannot send your SSH keys or Git credentials to another host.

To allow cross-host submodules from trusted repositories, set `git.submodules: all` in global config (`~/.config/skills/config.yaml`):

```bash
npx skills config set -g git.submodules all
```

`skills` ignores `git` keys in project `skills.config.yaml`.

## Telemetry

`skills` collects anonymous usage telemetry without personal information.

`skills` sends repository and skill identifiers only for GitHub repositories that GitHub confirms are public. Sources on other Git hosts are not reported, because their visibility cannot be verified. Security-audit requests run for confirmed-public GitHub repositories only. Set `DISABLE_TELEMETRY=1` or `DO_NOT_TRACK=1` to disable both.
