import { homedir, platform } from 'os';
import { dirname, join, resolve } from 'path';
import { existsSync, readFileSync, readdirSync } from 'fs';
import { sanitizeName } from '../skills/sanitize.ts';
import type { AgentConfig, AgentType } from '../types.ts';

interface PathContext {
  home: string;
  configHome: string;
}

interface DetectContext extends PathContext {
  cwd: string;
}

type AgentSpec = Omit<AgentConfig, 'name' | 'globalSkillsDir' | 'detectInstalled'> & {
  /**
   * Global skills directory resolver:
   * - `string`: relative to `home` (e.g. `'.cursor/skills'`)
   * - `function`: dynamic resolver receiving `{ home, configHome }`
   * - `undefined`: agent does not support global installation
   */
  globalSkillsDir?: string | ((ctx: PathContext) => string | undefined);
  /**
   * Installed detector:
   * - `string`: checks `existsSync(join(home, marker))`
   * - `function`: dynamic check receiving `{ cwd, home, configHome }`
   */
  detect: string | ((ctx: DetectContext) => boolean);
};

// Match xdg-basedir (not env-paths) to match OpenCode/Amp/Goose behavior on all platforms.
function getConfigHome(home: string): string {
  return process.env.XDG_CONFIG_HOME?.trim() || join(home, '.config');
}

function createDetectContext(cwd: string): DetectContext {
  const home = homedir();
  return { cwd, home, configHome: getConfigHome(home) };
}

function envHome(envVar: string, fallbackDir: string, home: string): string {
  return process.env[envVar]?.trim() || join(home, fallbackDir);
}

function getReasonixHome(home: string): string {
  return (
    process.env.REASONIX_HOME?.trim() ||
    (platform() === 'win32'
      ? join(process.env.APPDATA?.trim() || join(home, 'AppData', 'Roaming'), 'reasonix')
      : join(home, '.reasonix'))
  );
}

function packageJsonHasDependency(packageJsonPath: string, dependencyName: string): boolean {
  try {
    const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf-8')) as {
      dependencies?: Record<string, unknown>;
      devDependencies?: Record<string, unknown>;
    };
    return !!(
      packageJson.dependencies?.[dependencyName] || packageJson.devDependencies?.[dependencyName]
    );
  } catch {
    return false;
  }
}

// Only expand a standalone home prefix; paths such as ~other-user stay literal.
function expandHomePrefix(value: string, homeDir: string): string {
  if (value === '~') return homeDir;
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return join(homeDir, ...value.slice(2).split(/[/\\]+/));
  }
  return value;
}

export function getQwenHome(homeDir = homedir(), env: NodeJS.ProcessEnv = process.env): string {
  // Qwen resolves QWEN_HOME against cwd, without trimming or expanding env variables.
  return env.QWEN_HOME ? resolve(expandHomePrefix(env.QWEN_HOME, homeDir)) : join(homeDir, '.qwen');
}

export function getHermesHome(
  homeDir = homedir(),
  env: NodeJS.ProcessEnv = process.env,
  currentPlatform: NodeJS.Platform = platform()
): string {
  const override = env.HERMES_HOME?.trim();
  if (override) {
    // Hermes applies expandvars before expanduser. Leave undefined variables literal.
    const readEnv = (name: string): string | undefined =>
      Object.hasOwn(env, name) ? env[name] : undefined;
    const expanded = override.replace(
      /\$(?:\{([^}]+)\}|(\w+))/g,
      (match, braced, name) => readEnv(braced ?? name) ?? match
    );
    const platformExpanded =
      currentPlatform === 'win32'
        ? expanded.replace(/%([^%]+)%/g, (match, name) => readEnv(name) ?? match)
        : expanded;
    return expandHomePrefix(platformExpanded, homeDir);
  }
  const suffix = env.HERMES_DATA_DIR_SUFFIX ?? '';
  if (currentPlatform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim() || join(homeDir, 'AppData', 'Local');
    return join(localAppData, `hermes${suffix}`);
  }
  return join(homeDir, `.hermes${suffix}`);
}

export function getOpenClawGlobalSkillsDir(
  homeDir = homedir(),
  pathExists: (path: string) => boolean = existsSync,
  env: NodeJS.ProcessEnv = process.env
) {
  const overrideHome = env.OPENCLAW_HOME?.trim();
  if (overrideHome && overrideHome !== 'undefined' && overrideHome !== 'null') {
    homeDir = resolve(expandHomePrefix(overrideHome, homeDir));
  }
  const stateDir = env.OPENCLAW_STATE_DIR?.trim();
  if (stateDir) {
    return join(resolve(expandHomePrefix(stateDir, homeDir)), 'skills');
  }
  // Preserve legacy discovery only when no explicit state directory was selected.
  if (pathExists(join(homeDir, '.openclaw'))) {
    return join(homeDir, '.openclaw/skills');
  }
  if (pathExists(join(homeDir, '.clawdbot'))) {
    return join(homeDir, '.clawdbot/skills');
  }
  if (pathExists(join(homeDir, '.moltbot'))) {
    return join(homeDir, '.moltbot/skills');
  }
  return join(homeDir, '.openclaw/skills');
}

export function isZCodeInstalled(
  homeDir = homedir(),
  pathExists: (path: string) => boolean = existsSync
) {
  return pathExists(join(homeDir, '.zcode')) || pathExists('/Applications/ZCode.app');
}

export function isKimchiInstalled(
  homeDir = homedir(),
  pathExists: (path: string) => boolean = existsSync
) {
  return pathExists(join(homeDir, '.config', 'kimchi'));
}

export function isMiniMaxCodeInstalled(
  homeDir = homedir(),
  pathExists: (path: string) => boolean = existsSync
) {
  return pathExists(join(homeDir, '.minimax')) || pathExists('/Applications/MiniMax Code.app');
}

export function isPositAssistantInstalled(
  homeDir = homedir(),
  pathExists: (path: string) => boolean = existsSync
) {
  // ~/.positai is the pre-rename config dir, still present on installs
  // that haven't launched a current version yet.
  return pathExists(join(homeDir, '.posit/assistant')) || pathExists(join(homeDir, '.positai'));
}

export function isAstrBotProjectInstalled(
  cwd = process.cwd(),
  pathExists: (path: string) => boolean = existsSync
) {
  // Project-local markers only — not ASTRBOT_ROOT, ~/.astrbot, or bare data/.
  if (pathExists(join(cwd, 'astrbot'))) {
    return true;
  }
  return pathExists(join(cwd, 'data', 'plugins'));
}

export function isAstrBotInstalled(
  cwd = process.cwd(),
  homeDir = homedir(),
  pathExists: (path: string) => boolean = existsSync
) {
  if (process.env.ASTRBOT_ROOT?.trim()) {
    return true;
  }
  if (pathExists(join(homeDir, '.astrbot'))) {
    return true;
  }
  return isAstrBotProjectInstalled(cwd, pathExists);
}

/**
 * Directory (relative to an Eve project root) that holds subagents.
 * Each subagent owns its own skills at `agent/subagents/<name>/skills`,
 * mirroring the root agent's `agent/skills`.
 */
export const EVE_SUBAGENTS_DIR = join('agent', 'subagents');

/**
 * Discover the names of Eve subagents in a project.
 *
 * Eve supports subagents that each have their own skills directory at
 * `agent/subagents/<name>/skills`. This returns the `<name>` of every
 * subagent directory found under `agent/subagents/`, sorted alphabetically.
 * Returns an empty list when the directory doesn't exist or can't be read.
 */
export function getEveSubagents(cwd: string = process.cwd()): string[] {
  const dir = join(cwd, EVE_SUBAGENTS_DIR);
  if (!existsSync(dir)) {
    return [];
  }
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

/**
 * Resolve the skills directory for a specific Eve subagent, relative to the
 * project root: `agent/subagents/<name>/skills`. The subagent name is
 * sanitized to prevent directory traversal when it originates from user input.
 */
export function getEveSubagentSkillsDir(subagent: string, cwd?: string): string {
  const baseDir = cwd || process.cwd();
  return join(baseDir, EVE_SUBAGENTS_DIR, sanitizeName(subagent), 'skills');
}

async function stripIgnoredEveFrontmatter(raw: string): Promise<string> {
  const { parseFrontmatterAsync } = await import('../skills/frontmatter-fast.ts');
  const { data, content } = await parseFrontmatterAsync(raw);
  const eveData: Record<string, unknown> = {};

  if (typeof data.name === 'string') {
    eveData.name = data.name;
  }
  if (typeof data.description === 'string') {
    eveData.description = data.description;
  }
  if (typeof data.license === 'string') {
    eveData.license = data.license;
  }
  if (data.compatibility !== undefined) {
    eveData.compatibility = data.compatibility;
  }
  if (typeof data.version === 'string' || typeof data.version === 'number') {
    eveData.version = data.version;
  }
  if (data.metadata && typeof data.metadata === 'object' && !Array.isArray(data.metadata)) {
    eveData.metadata = data.metadata;
  }

  const keys = Object.keys(eveData);
  if (keys.length === 0) {
    return content.replace(/^\r?\n/u, '');
  }

  // Real nested YAML, not inline JSON
  const { stringify } = await import('yaml');
  const frontmatter = stringify(eveData).trimEnd();
  return `---\n${frontmatter}\n---\n${content.replace(/^\r?\n/u, '')}`;
}

const AGENT_SPECS: Record<AgentType, AgentSpec> = {
  'aider-desk': {
    displayName: 'AiderDesk',
    skillsDir: '.aider-desk/skills',
    globalSkillsDir: '.aider-desk/skills',
    detect: '.aider-desk',
  },
  amp: {
    displayName: 'Amp',
    skillsDir: '.agents/skills',
    globalSkillsDir: ({ configHome }) => join(configHome, 'agents/skills'),
    detect: ({ configHome }) => existsSync(join(configHome, 'amp')),
  },
  antigravity: {
    displayName: 'Antigravity',
    skillsDir: '.agents/skills',
    // agy, the IDE and Antigravity 2.0 read global skills from ~/.gemini/config/skills,
    // and none of them reads ~/.agents/skills outside a workspace.
    globalSkillsDir: '.gemini/config/skills',
    globalReadsCanonical: false,
    showInUniversalPrompt: false,
    detect: ({ home }) =>
      existsSync(join(home, '.gemini/antigravity')) ||
      existsSync(join(home, '.gemini/antigravity-ide')) ||
      existsSync(join(home, '.gemini/config/skills')) ||
      existsSync(join(home, '.gemini/config/config.json')),
  },
  'antigravity-cli': {
    displayName: 'Antigravity CLI',
    skillsDir: '.agents/skills',
    // agy, the IDE and Antigravity 2.0 read global skills from ~/.gemini/config/skills,
    // and none of them reads ~/.agents/skills outside a workspace.
    globalSkillsDir: '.gemini/config/skills',
    globalReadsCanonical: false,
    showInUniversalPrompt: false,
    detect: '.gemini/antigravity-cli',
  },
  astrbot: {
    displayName: 'AstrBot',
    skillsDir: 'data/skills',
    globalSkillsDir: '.astrbot/data/skills',
    detect: ({ cwd, home }) => isAstrBotInstalled(cwd, home),
    detectProject: (cwd) => isAstrBotProjectInstalled(cwd),
  },
  'autohand-code': {
    displayName: 'Autohand Code CLI',
    skillsDir: '.autohand/skills',
    globalSkillsDir: ({ home }) => join(envHome('AUTOHAND_HOME', '.autohand', home), 'skills'),
    detect: ({ home }) => existsSync(envHome('AUTOHAND_HOME', '.autohand', home)),
  },
  augment: {
    displayName: 'Augment',
    skillsDir: '.augment/skills',
    globalSkillsDir: '.augment/skills',
    detect: '.augment',
  },
  bob: {
    displayName: 'IBM Bob',
    skillsDir: '.bob/skills',
    globalSkillsDir: '.bob/skills',
    detect: '.bob',
  },
  'claude-code': {
    displayName: 'Claude Code',
    skillsDir: '.claude/skills',
    globalSkillsDir: ({ home }) => join(envHome('CLAUDE_CONFIG_DIR', '.claude', home), 'skills'),
    // Preserve the established project-install behavior from #1138 and #1607.
    createProjectSkillsDirByDefault: true,
    useCommand: 'claude',
    detect: ({ home }) => existsSync(envHome('CLAUDE_CONFIG_DIR', '.claude', home)),
  },
  openclaw: {
    displayName: 'OpenClaw',
    skillsDir: 'skills',
    globalSkillsDir: ({ home }) => getOpenClawGlobalSkillsDir(home),
    detect: ({ home }) => existsSync(dirname(getOpenClawGlobalSkillsDir(home))),
  },
  cline: {
    displayName: 'Cline',
    skillsDir: '.agents/skills',
    globalSkillsDir: '.agents/skills',
    detect: '.cline',
  },
  'codearts-agent': {
    displayName: 'CodeArts Agent',
    skillsDir: '.codeartsdoer/skills',
    globalSkillsDir: '.codeartsdoer/skills',
    detect: '.codeartsdoer',
  },
  codebuddy: {
    displayName: 'CodeBuddy',
    skillsDir: '.codebuddy/skills',
    globalSkillsDir: '.codebuddy/skills',
    detect: ({ cwd, home }) =>
      existsSync(join(cwd, '.codebuddy')) || existsSync(join(home, '.codebuddy')),
  },
  codemaker: {
    displayName: 'Codemaker',
    skillsDir: '.codemaker/skills',
    globalSkillsDir: '.codemaker/skills',
    detect: '.codemaker',
  },
  codestudio: {
    displayName: 'Code Studio',
    skillsDir: '.codestudio/skills',
    globalSkillsDir: '.codestudio/skills',
    detect: '.codestudio',
  },
  codex: {
    displayName: 'Codex',
    skillsDir: '.agents/skills',
    globalSkillsDir: '.agents/skills',
    useCommand: 'codex',
    detect: ({ home }) =>
      existsSync(envHome('CODEX_HOME', '.codex', home)) || existsSync('/etc/codex'),
  },
  'command-code': {
    displayName: 'Command Code',
    skillsDir: '.commandcode/skills',
    globalSkillsDir: '.commandcode/skills',
    detect: '.commandcode',
  },
  continue: {
    displayName: 'Continue',
    skillsDir: '.continue/skills',
    globalSkillsDir: '.continue/skills',
    detect: ({ cwd, home }) =>
      existsSync(join(cwd, '.continue')) || existsSync(join(home, '.continue')),
  },
  cortex: {
    displayName: 'Cortex Code',
    skillsDir: '.cortex/skills',
    globalSkillsDir: '.snowflake/cortex/skills',
    detect: '.snowflake/cortex',
  },
  crush: {
    displayName: 'Crush',
    skillsDir: '.crush/skills',
    globalSkillsDir: '.config/crush/skills',
    detect: '.config/crush',
  },
  cursor: {
    displayName: 'Cursor',
    skillsDir: '.agents/skills',
    globalSkillsDir: '.cursor/skills',
    detect: '.cursor',
  },
  deepagents: {
    displayName: 'Deep Agents',
    skillsDir: '.agents/skills',
    globalSkillsDir: '.deepagents/agent/skills',
    showInUniversalPrompt: false,
    detect: '.deepagents',
  },
  devin: {
    displayName: 'Devin for Terminal',
    skillsDir: '.devin/skills',
    globalSkillsDir: ({ configHome }) => join(configHome, 'devin/skills'),
    detect: ({ configHome }) => existsSync(join(configHome, 'devin')),
  },
  dexto: {
    displayName: 'Dexto',
    skillsDir: '.agents/skills',
    globalSkillsDir: '.agents/skills',
    showInUniversalPrompt: false,
    detect: '.dexto',
  },
  droid: {
    displayName: 'Droid',
    // Droid reads .agents/skills and ~/.agents/skills as compatibility
    // locations, so installing there avoids defining the same skill twice.
    // globalSkillsDir stays on ~/.factory/skills so `remove` still cleans up
    // skills placed there by earlier versions.
    skillsDir: '.agents/skills',
    globalSkillsDir: '.factory/skills',
    detect: '.factory',
  },
  eve: {
    displayName: 'Eve',
    skillsDir: 'agent/skills',
    globalSkillsDir: undefined,
    ownsCanonicalDir: true,
    transformSkillMd: stripIgnoredEveFrontmatter,
    supportsFlatMarkdownSkill: true,
    subagents: {
      discover: getEveSubagents,
      getSkillsDir: getEveSubagentSkillsDir,
      formatHint: (safeName) => `agent/subagents/${safeName}/skills`,
      promptMessage: 'Where should Eve skills be installed?',
    },
    projectExclusive: {
      targetLabel: 'eve agent',
      formatInstallPrompt: (subject) =>
        `Detected an eve project. Install ${subject} for your eve agent to use?`,
    },
    detect: ({ cwd }) =>
      existsSync(join(cwd, 'agent')) && packageJsonHasDependency(join(cwd, 'package.json'), 'eve'),
  },
  firebender: {
    displayName: 'Firebender',
    skillsDir: '.agents/skills',
    globalSkillsDir: '.firebender/skills',
    showInUniversalPrompt: false,
    detect: '.firebender',
  },
  forgecode: {
    displayName: 'ForgeCode',
    skillsDir: '.forge/skills',
    globalSkillsDir: '.forge/skills',
    detect: '.forge',
  },
  fx: {
    displayName: 'fx',
    // fx discovers these shared roots natively alongside its own .fx/skills roots.
    skillsDir: '.agents/skills',
    globalSkillsDir: '.agents/skills',
    detect: '.fx',
  },
  'gemini-cli': {
    displayName: 'Gemini CLI',
    skillsDir: '.agents/skills',
    globalSkillsDir: '.gemini/skills',
    detect: '.gemini',
  },
  'github-copilot': {
    displayName: 'GitHub Copilot',
    skillsDir: '.agents/skills',
    globalSkillsDir: '.copilot/skills',
    detect: '.copilot',
  },
  goose: {
    displayName: 'Goose',
    skillsDir: '.agents/skills',
    globalSkillsDir: ({ configHome }) => join(configHome, 'goose/skills'),
    detect: ({ configHome }) => existsSync(join(configHome, 'goose')),
  },
  grok: {
    displayName: 'Grok Build',
    skillsDir: '.grok/skills',
    globalSkillsDir: ({ home }) => join(envHome('GROK_HOME', '.grok', home), 'skills'),
    detect: ({ home }) => existsSync(envHome('GROK_HOME', '.grok', home)),
  },
  'hermes-agent': {
    displayName: 'Hermes Agent',
    skillsDir: '.hermes/skills',
    globalSkillsDir: ({ home }) => join(getHermesHome(home), 'skills'),
    detect: ({ home }) => existsSync(getHermesHome(home)),
  },
  'inference-sh': {
    displayName: 'inference.sh',
    skillsDir: '.inferencesh/skills',
    globalSkillsDir: '.inferencesh/skills',
    detect: '.inferencesh',
  },
  jazz: {
    displayName: 'Jazz',
    skillsDir: '.jazz/skills',
    globalSkillsDir: '.jazz/skills',
    detect: ({ cwd, home }) => existsSync(join(home, '.jazz')) || existsSync(join(cwd, '.jazz')),
  },
  junie: {
    displayName: 'Junie',
    skillsDir: '.junie/skills',
    globalSkillsDir: '.junie/skills',
    detect: '.junie',
  },
  'iflow-cli': {
    displayName: 'iFlow CLI',
    skillsDir: '.iflow/skills',
    globalSkillsDir: '.iflow/skills',
    detect: '.iflow',
  },
  kilo: {
    displayName: 'Kilo Code',
    skillsDir: '.agents/skills',
    globalSkillsDir: '.kilo/skills',
    detect: ({ home }) =>
      // `.kilocode` is the legacy config directory, kept here so existing
      // installs are still detected.
      existsSync(join(home, '.kilo')) || existsSync(join(home, '.kilocode')),
  },
  kimchi: {
    displayName: 'Kimchi',
    skillsDir: '.kimchi/skills',
    globalSkillsDir: '.config/kimchi/harness/skills',
    detect: ({ home }) => isKimchiInstalled(home),
  },
  'kimi-code-cli': {
    displayName: 'Kimi Code CLI',
    skillsDir: '.agents/skills',
    globalSkillsDir: '.agents/skills',
    detect: ({ home }) => existsSync(join(home, '.kimi-code')) || existsSync(join(home, '.kimi')),
  },
  'kiro-cli': {
    displayName: 'Kiro CLI',
    skillsDir: '.kiro/skills',
    globalSkillsDir: '.kiro/skills',
    detect: '.kiro',
  },
  kode: {
    displayName: 'Kode',
    skillsDir: '.kode/skills',
    globalSkillsDir: '.kode/skills',
    detect: '.kode',
  },
  lingma: {
    displayName: 'Lingma',
    skillsDir: '.lingma/skills',
    globalSkillsDir: '.lingma/skills',
    detect: '.lingma',
  },
  loaf: {
    displayName: 'Loaf',
    skillsDir: '.agents/skills',
    globalSkillsDir: '.agents/skills',
    showInUniversalPrompt: false,
    detect: '.loaf',
  },
  mcpjam: {
    displayName: 'MCPJam',
    skillsDir: '.mcpjam/skills',
    globalSkillsDir: '.mcpjam/skills',
    detect: '.mcpjam',
  },
  'minimax-code': {
    displayName: 'MiniMax Code',
    skillsDir: '.minimax/skills',
    globalSkillsDir: '.minimax/skills',
    detect: ({ home }) => isMiniMaxCodeInstalled(home),
  },
  'mistral-vibe': {
    displayName: 'Mistral Vibe',
    skillsDir: '.vibe/skills',
    globalSkillsDir: ({ home }) => join(envHome('VIBE_HOME', '.vibe', home), 'skills'),
    detect: ({ home }) => existsSync(envHome('VIBE_HOME', '.vibe', home)),
  },
  moxby: {
    displayName: 'Moxby',
    skillsDir: '.moxby/skills',
    globalSkillsDir: '.moxby/skills',
    detect: '.moxby',
  },
  mux: {
    displayName: 'Mux',
    skillsDir: '.mux/skills',
    globalSkillsDir: '.mux/skills',
    detect: '.mux',
  },
  opencode: {
    displayName: 'OpenCode',
    skillsDir: '.agents/skills',
    globalSkillsDir: ({ configHome }) => join(configHome, 'opencode/skills'),
    detect: ({ configHome }) => existsSync(join(configHome, 'opencode')),
  },
  openhands: {
    displayName: 'OpenHands',
    skillsDir: '.openhands/skills',
    globalSkillsDir: '.openhands/skills',
    detect: '.openhands',
  },
  ona: {
    displayName: 'Ona',
    skillsDir: '.ona/skills',
    globalSkillsDir: '.ona/skills',
    detect: '.ona',
  },
  pi: {
    displayName: 'Pi',
    // Pi natively reads the Agent Skills locations: `.agents/skills/` from the working
    // directory up through its ancestors, and `~/.agents/skills/` globally.
    // See https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/skills.md
    skillsDir: '.agents/skills',
    globalSkillsDir: '.agents/skills',
    detect: '.pi/agent',
  },
  'posit-assistant': {
    displayName: 'Posit Assistant',
    skillsDir: '.posit/assistant/skills',
    globalSkillsDir: '.posit/assistant/skills',
    detect: ({ home }) => isPositAssistantInstalled(home),
  },
  qoder: {
    displayName: 'Qoder',
    skillsDir: '.qoder/skills',
    globalSkillsDir: '.qoder/skills',
    detect: '.qoder',
  },
  'qoder-cn': {
    displayName: 'Qoder CN',
    skillsDir: '.qoder/skills',
    globalSkillsDir: '.qoder-cn/skills',
    detect: '.qoder-cn',
  },
  'qwen-code': {
    displayName: 'Qwen Code',
    skillsDir: '.qwen/skills',
    globalSkillsDir: ({ home }) => join(getQwenHome(home), 'skills'),
    detect: ({ home }) => existsSync(getQwenHome(home)),
  },
  replit: {
    displayName: 'Replit',
    skillsDir: '.agents/skills',
    globalSkillsDir: ({ configHome }) => join(configHome, 'agents/skills'),
    showInUniversalList: false,
    excludeFromFindSkills: true,
    detect: ({ cwd }) => existsSync(join(cwd, '.replit')),
  },
  reasonix: {
    displayName: 'Reasonix',
    skillsDir: '.reasonix/skills',
    globalSkillsDir: ({ home }) => join(getReasonixHome(home), 'skills'),
    detect: ({ home }) => existsSync(getReasonixHome(home)),
  },
  rovodev: {
    displayName: 'Rovo Dev',
    skillsDir: '.rovodev/skills',
    globalSkillsDir: '.rovodev/skills',
    detect: '.rovodev',
  },
  roo: {
    displayName: 'Roo Code',
    skillsDir: '.roo/skills',
    globalSkillsDir: '.roo/skills',
    detect: '.roo',
  },
  'sarvam-code': {
    displayName: 'Sarvam Code',
    skillsDir: '.agents/skills',
    globalSkillsDir: '.agents/skills',
    showInUniversalPrompt: false,
    useCommand: 'sarvam-code',
    detect: ({ home }) => existsSync(envHome('SARVAM_HOME', '.sarvam', home)),
  },
  'tabnine-cli': {
    displayName: 'Tabnine CLI',
    skillsDir: '.tabnine/agent/skills',
    globalSkillsDir: '.tabnine/agent/skills',
    detect: '.tabnine',
  },
  terramind: {
    displayName: 'Terramind',
    skillsDir: '.terramind/skills',
    globalSkillsDir: '.terramind/skills',
    detect: '.terramind',
  },
  tinycloud: {
    displayName: 'Tinycloud',
    skillsDir: '.tinycloud/skills',
    globalSkillsDir: '.tinycloud/skills',
    detect: '.tinycloud',
  },
  trae: {
    displayName: 'Trae',
    skillsDir: '.trae/skills',
    globalSkillsDir: '.trae/skills',
    detect: '.trae',
  },
  'trae-cn': {
    displayName: 'Trae CN',
    skillsDir: '.trae/skills',
    globalSkillsDir: '.trae-cn/skills',
    detect: '.trae-cn',
  },
  warp: {
    displayName: 'Warp',
    skillsDir: '.agents/skills',
    globalSkillsDir: '.agents/skills',
    detect: '.warp',
  },
  windsurf: {
    displayName: 'Windsurf',
    skillsDir: '.windsurf/skills',
    globalSkillsDir: '.codeium/windsurf/skills',
    detect: '.codeium/windsurf',
  },
  zed: {
    displayName: 'Zed',
    skillsDir: '.agents/skills',
    globalSkillsDir: '.agents/skills',
    detect: ({ configHome }) => {
      // Per Zed's config_dir() in crates/paths/src/paths.rs.
      const zedAppDataHome = process.env.APPDATA?.trim();
      const zedFlatpakConfigHome = process.env.FLATPAK_XDG_CONFIG_HOME?.trim();
      return (
        existsSync(join(configHome, 'zed')) ||
        (!!zedAppDataHome && existsSync(join(zedAppDataHome, 'Zed'))) ||
        (!!zedFlatpakConfigHome && existsSync(join(zedFlatpakConfigHome, 'zed')))
      );
    },
  },
  zcode: {
    displayName: 'ZCode',
    skillsDir: '.zcode/skills',
    globalSkillsDir: '.zcode/skills',
    detect: ({ home }) => isZCodeInstalled(home),
  },
  zencoder: {
    displayName: 'Zencoder',
    skillsDir: '.agents/skills',
    globalSkillsDir: '.agents/skills',
    detect: '.zencoder',
  },
  zenflow: {
    displayName: 'Zenflow',
    skillsDir: '.zencoder/skills',
    globalSkillsDir: '.zencoder/skills',
    detect: '.zencoder',
  },
  neovate: {
    displayName: 'Neovate',
    skillsDir: '.neovate/skills',
    globalSkillsDir: '.neovate/skills',
    detect: '.neovate',
  },
  pochi: {
    displayName: 'Pochi',
    skillsDir: '.pochi/skills',
    globalSkillsDir: '.pochi/skills',
    detect: '.pochi',
  },
  promptscript: {
    displayName: 'PromptScript',
    skillsDir: '.agents/skills',
    globalSkillsDir: undefined,
    showInUniversalPrompt: false,
    detect: ({ cwd }) =>
      existsSync(join(cwd, '.promptscript')) || existsSync(join(cwd, 'promptscript.yaml')),
  },
  adal: {
    displayName: 'AdaL',
    skillsDir: '.adal/skills',
    globalSkillsDir: '.adal/skills',
    detect: '.adal',
  },
  universal: {
    displayName: 'Universal',
    skillsDir: '.agents/skills',
    globalSkillsDir: ({ configHome }) => join(configHome, 'agents/skills'),
    showInUniversalList: false,
    detect: () => false,
  },
};

function resolveGlobalSkillsDir(spec: AgentSpec, ctx?: PathContext): string | undefined {
  const resolver = spec.globalSkillsDir;
  if (resolver === undefined) return undefined;
  const home = ctx ? ctx.home : homedir();
  if (typeof resolver === 'string') return join(home, resolver);
  return resolver(ctx ?? { home, configHome: getConfigHome(home) });
}

function runDetect(spec: AgentSpec, ctx: DetectContext): boolean {
  if (typeof spec.detect === 'string') {
    return existsSync(join(ctx.home, spec.detect));
  }
  return spec.detect(ctx);
}

function createAgentConfig(type: AgentType, spec: AgentSpec): AgentConfig {
  const { detect: _detect, globalSkillsDir: _globalSkillsDir, ...rest } = spec;
  return {
    name: type,
    ...rest,
    get globalSkillsDir() {
      return resolveGlobalSkillsDir(spec);
    },
    detectInstalled: async (cwd = process.cwd()) => runDetect(spec, createDetectContext(cwd)),
  };
}

const AGENT_IDS = Object.keys(AGENT_SPECS) as AgentType[];
const agentCache = new Map<AgentType, AgentConfig>();

export const UNIVERSAL_AGENT_ID: AgentType = 'universal';

/** Agents pre-selected when prompting with no detected agents and no selection history. */
export const DEFAULT_SELECTED_AGENTS: readonly AgentType[] = [
  'claude-code',
  'opencode',
  'codex',
  'grok',
];

export function isValidAgentId(id: string): id is AgentType {
  return Object.hasOwn(AGENT_SPECS, id);
}

export function getAgentIds(): readonly AgentType[] {
  return AGENT_IDS;
}

export function getAgent(type: AgentType): AgentConfig {
  let config = agentCache.get(type);
  if (!config) {
    config = createAgentConfig(type, AGENT_SPECS[type]);
    agentCache.set(type, config);
  }
  return config;
}

/**
 * Lazy, on-demand agent registry. Accessing `agents[id]` materializes only that
 * agent's `AgentConfig`, and `globalSkillsDir` resolves dynamically when read so
 * importing this module performs zero filesystem I/O, `homedir()`, or env lookups.
 */
export const agents: Record<AgentType, AgentConfig> = new Proxy(
  {} as Record<AgentType, AgentConfig>,
  {
    get(_target, prop) {
      if (typeof prop === 'string' && isValidAgentId(prop)) {
        return getAgent(prop);
      }
      return undefined;
    },
    has(_target, prop) {
      return typeof prop === 'string' && isValidAgentId(prop);
    },
    ownKeys() {
      return AGENT_IDS;
    },
    getOwnPropertyDescriptor(_target, prop) {
      if (typeof prop === 'string' && isValidAgentId(prop)) {
        return {
          configurable: true,
          enumerable: true,
          get: () => getAgent(prop),
        };
      }
      return undefined;
    },
  }
);

// Project skill dirs from before these agents moved to the universal `.agents/skills`.
// Existing skill repositories still publish skills there.
const LEGACY_AGENT_PROJECT_SKILL_DIRS = [
  '.cline/skills',
  '.codex/skills',
  '.factory/skills',
  '.github/skills',
  '.goose/skills',
  '.kilo/skills',
  '.kilocode/skills',
  '.opencode/skills',
  '.pi/skills',
  '.zencoder/skills',
];

/** Agent project skill dirs searched during discovery. The root `skills/` dir is handled separately. */
export const AGENT_PROJECT_SKILL_DIRS = [
  ...new Set([
    ...AGENT_IDS.map((id) => AGENT_SPECS[id].skillsDir),
    ...LEGACY_AGENT_PROJECT_SKILL_DIRS,
  ]),
]
  .filter((dir) => dir !== 'skills')
  .sort();

export async function detectInstalledAgents(cwd: string = process.cwd()): Promise<AgentType[]> {
  const ctx = createDetectContext(cwd);
  const installed: AgentType[] = [];
  for (const id of AGENT_IDS) {
    if (runDetect(AGENT_SPECS[id], ctx)) {
      installed.push(id);
    }
  }
  return installed;
}

/**
 * Returns agents that use the universal .agents/skills directory.
 * These agents share a common skill location and don't need symlinks.
 * Agents with showInUniversalList: false are excluded.
 */
export function getUniversalAgents(): AgentType[] {
  return AGENT_IDS.filter((id) => {
    const spec = AGENT_SPECS[id];
    return spec.skillsDir === '.agents/skills' && spec.showInUniversalList !== false;
  });
}

/**
 * Returns the subset of universal agents shown in the interactive locked section.
 * All universal agents are still installed; this only keeps the prompt readable.
 */
export function getVisibleUniversalAgents(): AgentType[] {
  return AGENT_IDS.filter((id) => {
    const spec = AGENT_SPECS[id];
    return (
      spec.skillsDir === '.agents/skills' &&
      spec.showInUniversalList !== false &&
      spec.showInUniversalPrompt !== false
    );
  });
}

/**
 * Returns agents that use agent-specific skill directories (not universal).
 * These agents need symlinks from the canonical .agents/skills location.
 */
export function getNonUniversalAgents(): AgentType[] {
  return AGENT_IDS.filter((id) => AGENT_SPECS[id].skillsDir !== '.agents/skills');
}

/**
 * Check if an agent uses the universal .agents/skills directory.
 */
export function isUniversalAgent(type: AgentType): boolean {
  return AGENT_SPECS[type].skillsDir === '.agents/skills';
}

/**
 * Check if an agent reads the canonical ~/.agents/skills directory for global
 * installs, so a global install needs nothing in its own globalSkillsDir.
 */
export function readsCanonicalGlobally(type: AgentType): boolean {
  return isUniversalAgent(type) && AGENT_SPECS[type].globalReadsCanonical !== false;
}

/** Check whether an agent supports global installation without resolving paths or hitting disk. */
export function supportsGlobalInstall(type: AgentType): boolean {
  return AGENT_SPECS[type].globalSkillsDir !== undefined;
}

/**
 * Resolve every agent's skills directory for a scope, sharing one `homedir()`
 * and `configHome` lookup across all agents without materializing `AgentConfig` objects.
 */
export function getAgentSkillsDirMap(
  isGlobal: boolean,
  cwd: string = process.cwd()
): Map<AgentType, string> {
  const dirs = new Map<AgentType, string>();
  if (isGlobal) {
    const home = homedir();
    const ctx: PathContext = { home, configHome: getConfigHome(home) };
    for (const id of AGENT_IDS) {
      const dir = resolveGlobalSkillsDir(AGENT_SPECS[id], ctx);
      if (dir !== undefined) dirs.set(id, dir);
    }
  } else {
    for (const id of AGENT_IDS) {
      dirs.set(id, join(cwd, AGENT_SPECS[id].skillsDir));
    }
  }
  return dirs;
}

/** Agents that support project-scoped subagents (e.g. `--subagent`). */
export function getSubagentAgents(): AgentType[] {
  return AGENT_IDS.filter((id) => AGENT_SPECS[id].subagents !== undefined);
}

/** Agents that own their own canonical copy instead of sharing `.agents/skills`. */
export function getOwnCanonicalAgents(): AgentType[] {
  return AGENT_IDS.filter((id) => AGENT_SPECS[id].ownsCanonicalDir === true);
}

/** Agents supported by `skills use --agent <id>`. */
export function getUseSupportedAgents(): AgentType[] {
  return AGENT_IDS.filter((id) => AGENT_SPECS[id].useCommand !== undefined);
}

/** Discover all project-scoped subagent skill directories across every subagent-capable agent. */
export function getAllSubagentSkillsDirs(
  cwd: string = process.cwd()
): Array<{ agent: AgentType; dir: string }> {
  const dirs: Array<{ agent: AgentType; dir: string }> = [];
  for (const id of AGENT_IDS) {
    const subagents = AGENT_SPECS[id].subagents;
    if (!subagents) continue;
    for (const name of subagents.discover(cwd)) {
      dirs.push({ agent: id, dir: subagents.getSkillsDir(name, cwd) });
    }
  }
  return dirs;
}
