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
  /**
   * Root folder of the skills-dir plugin that contains this skill (a folder with
   * `.claude-plugin/plugin.json` and no `SKILL.md` of its own). Installed as one
   * unit so the plugin manifest, hooks and sibling skills survive.
   */
  pluginRoot?: string;
  /**
   * Per-agent install unit override when enforcing persisted destinations from a
   * lock entry: a string pins a skills-dir plugin to that directory name, while
   * `null` forces installing the skill folder itself instead of a plugin root.
   */
  lockedTargets?: Readonly<Record<string, string | null>>;
  metadata?: Record<string, unknown>;
  /**
   * The name the source publishes this skill under, set when it is installed
   * under another name (`add --rename`). `name` is then the installed name.
   */
  renamedFrom?: string;
  /** Actual entrypoint filename when it differs in casing from `SKILL.md` (e.g., `skill.md`). */
  skillMdFile?: string;
}

export interface AgentConfig {
  name: string;
  displayName: string;
  skillsDir: string;
  /** Global skills directory. Set to undefined if the agent doesn't support global installation. */
  globalSkillsDir: string | undefined;
  /** `cwd` is the project directory for agents detected by project markers. */
  detectInstalled: (cwd?: string) => Promise<boolean>;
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
