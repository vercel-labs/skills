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
  rawContent?: string;
  /** Name of the plugin this skill belongs to (if any) */
  pluginName?: string;
  /** Names of the plugins listing this skill, in manifest order (if any) */
  pluginNames?: string[];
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
  /** Source skill name when installed with `--rename` (`name` holds the installed name). */
  renamedFrom?: string;
  /** Entrypoint filename when casing differs from `SKILL.md` (e.g. `skill.md`). */
  skillMdFile?: string;
}

export interface AgentSubagentConfig {
  discover: (cwd?: string) => string[];
  getSkillsDir: (subagent: string, cwd?: string) => string;
  formatHint: (safeName: string) => string;
  promptMessage: string;
}

export interface AgentProjectExclusiveConfig {
  targetLabel: string;
  formatInstallPrompt: (skillSubject: string) => string;
}

export interface AgentConfig {
  name: string;
  displayName: string;
  skillsDir: string;
  /** Global skills directory, or `undefined` for project-only agents. */
  globalSkillsDir: string | undefined;
  detectInstalled: (cwd?: string) => Promise<boolean>;
  /** Custom project-presence check; defaults to checking `skillsDir` root in `cwd`. */
  detectProject?: (cwd: string) => boolean;
  /** @default true */
  showInUniversalList?: boolean;
  /** @default true */
  showInUniversalPrompt?: boolean;
  /** False when a universal agent reads only its own `globalSkillsDir` globally. @default true */
  globalReadsCanonical?: boolean;
  /** Allow non-interactive project installs to create a missing skills root. */
  createProjectSkillsDirByDefault?: boolean;
  /** CLI binary spawned by `skills use --agent <id>`. */
  useCommand?: string;
  /** Skip one-time `find-skills` follow-up install. */
  excludeFromFindSkills?: boolean;
  /** Store this agent's canonical copy in its own skills directory instead of `.agents/skills`. */
  ownsCanonicalDir?: boolean;
  transformSkillMd?: (content: string) => Promise<string>;
  /** Install unpackaged blob skills without `SKILL.md` as flat `<name>.md` files. */
  supportsFlatMarkdownSkill?: boolean;
  subagents?: AgentSubagentConfig;
  /** Offer as sole project target instead of showing in the general interactive picker. */
  projectExclusive?: AgentProjectExclusiveConfig;
}

export interface ParsedSource {
  type: 'github' | 'gitlab' | 'git' | 'local' | 'well-known' | 'download';
  url: string;
  subpath?: string;
  localPath?: string;
  ref?: string;
  /** Skill name from `@skill` syntax (e.g. `owner/repo@skill`). */
  skillFilter?: string;
}

export interface Spinner {
  start(message?: string): void;
  stop(message?: string): void;
  message(message?: string): void;
  clear(): void;
}
