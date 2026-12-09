type K<S extends string> = S extends `${infer A} ${infer B}` ? A | K<B> : S;
export type AgentType = K<
  | 'aider-desk amp antigravity antigravity-cli astrbot autohand-code augment bob claude-code openclaw cline codearts-agent codebuddy codemaker codestudio codex'
  | 'command-code continue cortex crush cursor deepagents devin dexto droid eve firebender forgecode fx gemini-cli github-copilot goose'
  | 'grok hermes-agent inference-sh iflow-cli jazz junie kilo kimchi kimi-code-cli kiro-cli kode lingma loaf mcpjam minimax-code mistral-vibe'
  | 'moxby mux neovate opencode openhands ona pi posit-assistant qoder qoder-cn qwen-code replit reasonix roo rovodev sarvam-code'
  | 'tabnine-cli terramind tinycloud trae trae-cn warp windsurf zed zcode zencoder zenflow pochi promptscript adal universal'
>;
export type Skill = Record<K<'name description path'>, string> &
  Partial<Record<K<'rawContent pluginName renamedFrom'>, string>> & {
    metadata?: Record<string, unknown>;
  };
export type AgentConfig = Record<K<'name displayName skillsDir'>, string> &
  Partial<
    Record<
      K<'showInUniversalList showInUniversalPrompt globalReadsCanonical createProjectSkillsDirByDefault'>,
      boolean
    >
  > & {
    globalSkillsDir: string | undefined;
    detectInstalled: (cwd?: string) => Promise<boolean>;
  };
export type ParsedSource = Partial<Record<K<'subpath localPath ref skillFilter'>, string>> & {
  type: K<'github gitlab git local well-known download'>;
  url: string;
};
export type Spinner = Record<'start' | 'stop' | 'message', (m?: string) => void> & {
  clear(): void;
};
