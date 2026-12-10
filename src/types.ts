export type AgentType =
  | 'aider-desk'
  | 'amp'
  | 'antigravity'
  | 'antigravity-cli'
  | 'astrbot'
  | 'autohand-code'
  | 'augment'
  | 'bob'
  | 'claude-code'
  | 'openclaw'
  | 'cline'
  | 'codearts-agent'
  | 'codebuddy'
  | 'codemaker'
  | 'codestudio'
  | 'codex'
  | 'command-code'
  | 'continue'
  | 'cortex'
  | 'crush'
  | 'cursor'
  | 'deepagents'
  | 'deepseek-harness'
  | 'devin'
  | 'dexto'
  | 'droid'
  | 'eve'
  | 'firebender'
  | 'forgecode'
  | 'fx'
  | 'gemini-cli'
  | 'github-copilot'
  | 'goose'
  | 'grok'
  | 'hermes-agent'
  | 'inference-sh'
  | 'iflow-cli'
  | 'jazz'
  | 'junie'
  | 'kilo'
  | 'kimchi'
  | 'kimi-code-cli'
  | 'kiro-cli'
  | 'kode'
  | 'lingma'
  | 'loaf'
  | 'mcpjam'
  | 'minimax-code'
  | 'mistral-vibe'
  | 'moxby'
  | 'mux'
  | 'neovate'
  | 'opencode'
  | 'openhands'
  | 'ona'
  | 'pi'
  | 'posit-assistant'
  | 'qoder'
  | 'qoder-cn'
  | 'qwen-code'
  | 'replit'
  | 'reasonix'
  | 'roo'
  | 'rovodev'
  | 'sarvam-code'
  | 'tabnine-cli'
  | 'terramind'
  | 'tinycloud'
  | 'trae'
  | 'trae-cn'
  | 'warp'
  | 'windsurf'
  | 'zed'
  | 'zcode'
  | 'zencoder'
  | 'zenflow'
  | 'pochi'
  | 'promptscript'
  | 'adal'
  | 'universal';

export interface Skill {
  name: string;
  description: string;
  path: string;
  /** Raw SKILL.md content for hashing */
  rawContent?: string;
  /** Name of the plugin this skill belongs to (if any) */
  pluginName?: string;
  metadata?: Record<string, unknown>;
  /**
   * The name the source publishes this skill under, set when it is installed
   * under another name (`add --rename`). `name` is then the installed name.
   */
  renamedFrom?: string;
  /** Actual entrypoint filename when it differs in casing from `SKILL.md` (e.g., `skill.md`). */
  skillMdFile?: string;
}

export interface AgentSubagentConfig {
  /** Discover named subagents in a project directory (sorted). */
  discover: (cwd?: string) => string[];
  /** Resolve the skills directory for a named subagent relative to project `cwd`. */
  getSkillsDir: (subagent: string, cwd?: string) => string;
  /** Display hint for a subagent's skills path in prompts (e.g. `agent/subagents/<name>/skills`). */
  formatHint: (safeName: string) => string;
  /** Prompt message when asking which subagents to install into. */
  promptMessage: string;
}

export interface AgentProjectExclusiveConfig {
  /** Display label used when logging auto-selection (e.g. "eve agent"). */
  targetLabel: string;
  /** Format the interactive confirmation prompt for a detected exclusive project agent. */
  formatInstallPrompt: (skillSubject: string) => string;
}

export interface AgentConfig {
  name: string;
  displayName: string;
  skillsDir: string;
  /** Global skills directory. Set to undefined if the agent doesn't support global installation. */
  globalSkillsDir: string | undefined;
  /** `cwd` is the project directory for agents detected by project markers. */
  detectInstalled: (cwd?: string) => Promise<boolean>;
  /**
   * Custom check for whether this agent is present in a project directory.
   * Defaults to checking that the top-level directory of `skillsDir` exists in `cwd`.
   */
  detectProject?: (cwd: string) => boolean;
  /** Whether to show this agent in the universal agents list. Defaults to true. */
  showInUniversalList?: boolean;
  /** Whether to display this universal agent in the interactive locked section. Defaults to true. */
  showInUniversalPrompt?: boolean;
  /**
   * Whether a universal agent reads the canonical ~/.agents/skills directory for
   * global installs. Defaults to true. Set to false for an agent that uses
   * .agents/skills in a project but reads only its own globalSkillsDir.
   */
  globalReadsCanonical?: boolean;
  /** Whether automatic project installs may create this agent's missing skills root. */
  createProjectSkillsDirByDefault?: boolean;
  /** CLI command spawned by `skills use --agent <id>` when supported. */
  useCommand?: string;
  /** Exclude this agent from the one-time `find-skills` follow-up install. */
  excludeFromFindSkills?: boolean;
  /**
   * Whether this agent owns its own canonical copy rather than sharing `.agents/skills`.
   * In symlink mode the canonical copy lives in the agent's own skills directory.
   */
  ownsCanonicalDir?: boolean;
  /** Optional transform applied to `SKILL.md` contents when copying/writing for this agent. */
  transformSkillMd?: (content: string) => Promise<string>;
  /** Whether unpackaged blob skills (without SKILL.md) install as a flat `<name>.md` file. */
  supportsFlatMarkdownSkill?: boolean;
  /** Project-scoped subagent discovery and path resolution, if the agent supports subagents. */
  subagents?: AgentSubagentConfig;
  /**
   * When detected in a project, offer/prefer this agent as the sole project target
   * instead of listing it in the general interactive agent picker.
   */
  projectExclusive?: AgentProjectExclusiveConfig;
}

export interface ParsedSource {
  type: 'github' | 'gitlab' | 'git' | 'local' | 'well-known' | 'download';
  url: string;
  subpath?: string;
  localPath?: string;
  ref?: string;
  /** Skill name extracted from @skill syntax (e.g., owner/repo@skill-name) */
  skillFilter?: string;
}

/** The spinner surface commands use; satisfied by clack's spinner and `silentSpinner`. */
export interface Spinner {
  start(message?: string): void;
  stop(message?: string): void;
  message(message?: string): void;
  clear(): void;
}
