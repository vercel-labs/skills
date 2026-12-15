# Supported agents

[README](../README.md)

`skills` detects installed coding agents and prompts you to select targets when it finds none.

<!-- supported-agents:start -->
| Agent | `--agent` | Project Path | Global Path |
|-------|-----------|--------------|-------------|
| AiderDesk | `aider-desk` | `.aider-desk/skills/` | `~/.aider-desk/skills/` |
| Amp, Antigravity CLI, Autohand Code CLI, Augment, Cline, Code Studio, Codex, Command Code, Crush, Cursor, Deep Agents, Devin for Terminal, Dexto, Droid, Firebender, fx, Gemini CLI, GitHub Copilot, Goose, Grok Build, Junie, Kilo Code, Kimchi, Kimi Code CLI, Kiro CLI, Loaf, MCPJam, MiniMax Code, Mistral Vibe, Mux, OpenCode, OpenHands, Pi, Posit Assistant, Qoder, Qwen Code, Reasonix, Rovo Dev, Roo Code, Sarvam Code, Tabnine CLI, Warp, Windsurf, Zed, ZCode, Zencoder, Zenflow, Pochi | `amp`, `antigravity-cli`, `autohand-code`, `augment`, `cline`, `codestudio`, `codex`, `command-code`, `crush`, `cursor`, `deepagents`, `devin`, `dexto`, `droid`, `firebender`, `fx`, `gemini-cli`, `github-copilot`, `goose`, `grok`, `junie`, `kilo`, `kimchi`, `kimi-code-cli`, `kiro-cli`, `loaf`, `mcpjam`, `minimax-code`, `mistral-vibe`, `mux`, `opencode`, `openhands`, `pi`, `posit-assistant`, `qoder`, `qwen-code`, `reasonix`, `rovodev`, `roo`, `sarvam-code`, `tabnine-cli`, `warp`, `windsurf`, `zed`, `zcode`, `zencoder`, `zenflow`, `pochi` | `.agents/skills/` | `~/.agents/skills/` |
| Antigravity | `antigravity` | `.agents/skills/` | `~/.gemini/config/skills/` |
| AstrBot | `astrbot` | `data/skills/` | `~/.astrbot/data/skills/` |
| IBM Bob | `bob` | `.bob/skills/` | `~/.bob/skills/` |
| Claude Code | `claude-code` | `.claude/skills/` | `~/.claude/skills/` |
| OpenClaw | `openclaw` | `.agents/skills/` | `~/.openclaw/skills/` |
| CodeArts Agent | `codearts-agent` | `.codeartsdoer/skills/` | `~/.codeartsdoer/skills/` |
| CodeBuddy | `codebuddy` | `.codebuddy/skills/` | `~/.codebuddy/skills/` |
| Codemaker | `codemaker` | `.codemaker/skills/` | `~/.codemaker/skills/` |
| Continue | `continue` | `.continue/skills/` | `~/.continue/skills/` |
| Cortex Code | `cortex` | `.agents/skills/` | `~/.snowflake/cortex/skills/` |
| Eve | `eve` | `agent/skills/` | N/A (project-only) |
| ForgeCode | `forgecode` | `.forge/skills/` | `~/.agents/skills/` |
| Hermes Agent | `hermes-agent` | `.agents/skills/` | `~/.hermes/skills/` |
| inference.sh | `inference-sh` | `.inferencesh/skills/` | `~/.inferencesh/skills/` |
| Jazz | `jazz` | `.jazz/skills/` | `~/.agents/skills/` |
| iFlow CLI | `iflow-cli` | `.iflow/skills/` | `~/.iflow/skills/` |
| Kode | `kode` | `.kode/skills/` | `~/.kode/skills/` |
| Lingma | `lingma` | `.lingma/skills/` | `~/.lingma/skills/` |
| Moxby | `moxby` | `.moxby/skills/` | `~/.moxby/skills/` |
| Ona | `ona` | `.agents/skills/` | `~/.ona/skills/` |
| Qoder CN | `qoder-cn` | `.qoder/skills/` | `~/.qoder-cn/skills/` |
| Replit, PromptScript | `replit`, `promptscript` | `.agents/skills/` | N/A (project-only) |
| Terramind | `terramind` | `.terramind/skills/` | `~/.terramind/skills/` |
| Tinycloud | `tinycloud` | `.tinycloud/skills/` | `~/.tinycloud/skills/` |
| Trae | `trae` | `.trae/skills/` | `~/.trae/skills/` |
| Trae CN | `trae-cn` | `.trae/skills/` | `~/.trae-cn/skills/` |
| Neovate | `neovate` | `.neovate/skills/` | `~/.neovate/skills/` |
| AdaL | `adal` | `.adal/skills/` | `~/.adal/skills/` |
| Universal | `universal` | `.agents/skills/` | `~/.config/agents/skills/` |
<!-- supported-agents:end -->

> [!NOTE]
> **Kiro CLI:** The default agent loads skills from `.kiro/skills/` and `~/.kiro/skills/` with no configuration. Custom agents require adding skills to `resources` in `.kiro/agents/<agent>.json`:
>
> ```json
> {
>   "resources": ["skill://.kiro/skills/**/SKILL.md"]
> }
> ```

## Compatibility

All agents follow the [Agent Skills specification](https://agentskills.io). Optional feature support varies by agent:

| Feature | OpenCode | OpenHands | Claude Code | Cline | CodeBuddy | Codex | Command Code | Kiro CLI | Cursor | Antigravity | Roo Code | Github Copilot | Amp | OpenClaw | Neovate | Pi | Qoder | Zencoder |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Basic skills | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Yes |
| `allowed-tools` | Yes | Yes | Yes | Yes | Yes | Yes | Yes | No | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Yes | Yes | No |
| `context: fork` | No | No | Yes | No | No | No | No | No | No | No | No | No | No | No | No | No | No | No |
| Hooks | No | No | Yes | Yes | No | No | No | Yes | No | No | No | No | No | No | No | No | No | No |

## Related Links

- [Agent Skills Specification](https://agentskills.io)
- [Skills Directory](https://skills.sh)
- [Vercel Agent Skills](https://github.com/vercel-labs/agent-skills)

Agent skill docs:
[Amp](https://ampcode.com/manual#agent-skills),
[Antigravity](https://antigravity.google/docs/skills),
[Claude Code](https://code.claude.com/docs/en/skills),
[Cline](https://docs.cline.bot/features/skills),
[CodeBuddy](https://www.codebuddy.ai/docs/ide/Features/Skills),
[Codex](https://developers.openai.com/codex/skills),
[Command Code](https://commandcode.ai/docs/skills),
[Crush](https://github.com/charmbracelet/crush?tab=readme-ov-file#agent-skills),
[Cursor](https://cursor.com/docs/context/skills),
[Factory AI / Droid](https://docs.factory.ai/cli/configuration/skills),
[Firebender](https://docs.firebender.com/multi-agent/skills),
[Gemini CLI](https://geminicli.com/docs/cli/skills/),
[GitHub Copilot](https://docs.github.com/en/copilot/concepts/agents/about-agent-skills),
[iFlow CLI](https://platform.iflow.cn/en/cli/examples/skill),
[Kimi Code CLI](https://moonshotai.github.io/kimi-code/en/customization/skills),
[Kiro CLI](https://kiro.dev/docs/cli/custom-agents/configuration-reference/#skill-resources),
[Kode](https://github.com/shareAI-lab/kode/blob/main/docs/skills.md),
[OpenClaw](https://docs.openclaw.ai/tools/skills),
[OpenCode](https://opencode.ai/docs/skills),
[OpenHands](https://docs.openhands.ai/modules/usage/how-to/using-skills),
[Pi](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/skills.md),
[Posit Assistant](https://assistant.posit.co/docs/features/skills/),
[Qoder](https://docs.qoder.com/cli/Skills),
[Qwen Code](https://qwenlm.github.io/qwen-code-docs/en/users/features/skills/),
[Replit](https://docs.replit.com/replitai/skills),
[Roo Code](https://docs.roocode.com/features/skills),
[Trae](https://docs.trae.ai/ide/skills).
