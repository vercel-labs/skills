import { homedir, platform } from 'os';
import { join } from 'path';
import { existsSync, readFileSync, readdirSync } from 'fs';
import { xdgConfig } from 'xdg-basedir';
import type { AgentConfig, AgentType } from '../types.ts';

const home = homedir();
// Use xdg-basedir (not env-paths) to match OpenCode/Amp/Goose behavior on all platforms.
const configHome = xdgConfig ?? join(home, '.config');

const homePath = (...segments: string[]) => join(home, ...segments);
const configPath = (...segments: string[]) => join(configHome, ...segments);
const envOrHomeDir = (envVar: string, fallbackDir: string) =>
  process.env[envVar]?.trim() || homePath(fallbackDir);

const reasonixHome =
  process.env.REASONIX_HOME?.trim() ||
  (platform() === 'win32'
    ? join(process.env.APPDATA?.trim() || homePath('AppData', 'Roaming'), 'reasonix')
    : homePath('.reasonix'));

// Per Zed's config_dir() in crates/paths/src/paths.rs.
const zedConfigPaths = [
  configPath('zed'),
  ...(process.env.APPDATA?.trim() ? [join(process.env.APPDATA.trim(), 'Zed')] : []),
  ...(process.env.FLATPAK_XDG_CONFIG_HOME?.trim()
    ? [join(process.env.FLATPAK_XDG_CONFIG_HOME.trim(), 'zed')]
    : []),
];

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

type PathExists = (path: string) => boolean;

/** OpenClaw was previously named Clawdbot / Moltbot; prefer whichever legacy config dir exists. */
const OPENCLAW_CONFIG_DIR_NAMES = ['.openclaw', '.clawdbot', '.moltbot'] as const;

export function getOpenClawGlobalSkillsDir(homeDir = home, pathExists: PathExists = existsSync) {
  const dirName =
    OPENCLAW_CONFIG_DIR_NAMES.find((candidate) => pathExists(join(homeDir, candidate))) ??
    '.openclaw';
  return join(homeDir, `${dirName}/skills`);
}

export function isZCodeInstalled(homeDir = home, pathExists: PathExists = existsSync) {
  return pathExists(join(homeDir, '.zcode')) || pathExists('/Applications/ZCode.app');
}

export function isKimchiInstalled(homeDir = home, pathExists: PathExists = existsSync) {
  return pathExists(join(homeDir, '.config', 'kimchi'));
}

export function isMiniMaxCodeInstalled(homeDir = home, pathExists: PathExists = existsSync) {
  return pathExists(join(homeDir, '.minimax')) || pathExists('/Applications/MiniMax Code.app');
}

export function isPositAssistantInstalled(homeDir = home, pathExists: PathExists = existsSync) {
  // ~/.positai is the pre-rename config dir, still present on installs
  // that haven't launched a current version yet.
  return pathExists(join(homeDir, '.posit/assistant')) || pathExists(join(homeDir, '.positai'));
}

type DetectSource = string | string[] | ((cwd?: string) => boolean | Promise<boolean>);
type AgentFlags = Pick<
  AgentConfig,
  | 'showInUniversalList'
  | 'showInUniversalPrompt'
  | 'globalReadsCanonical'
  | 'createProjectSkillsDirByDefault'
>;
type FullAgentSpec = [
  displayName: string,
  skillsDir: string,
  globalSkillsDir: string | undefined,
  detect: DetectSource,
  flags?: AgentFlags,
];
// Shorthand `[displayName, dirName?]` defaults to `dirName = '.' + agentId`,
// `skillsDir = '<dir>/skills'`, `globalSkillsDir = '~/<dir>/skills'`, and detects `~/<dir>`.
type AgentSpec = [displayName: string, dirName?: string] | FullAgentSpec;

const UNIVERSAL_SKILLS_DIR = '.agents/skills';
const CANONICAL_GLOBAL_DIR = homePath(UNIVERSAL_SKILLS_DIR);
const XDG_UNIVERSAL_GLOBAL_DIR = configPath('agents/skills');
// agy, the IDE, and Antigravity 2.0 read global skills from ~/.gemini/config/skills,
// and none of them reads ~/.agents/skills outside a workspace.
const ANTIGRAVITY_GLOBAL_DIR = homePath('.gemini/config/skills');

const HIDE_IN_UNIVERSAL_PROMPT: AgentFlags = { showInUniversalPrompt: false };
const HIDE_IN_UNIVERSAL_LIST: AgentFlags = { showInUniversalList: false };
const ANTIGRAVITY_FLAGS: AgentFlags = { globalReadsCanonical: false, showInUniversalPrompt: false };
// Preserve the established Claude Code project-install behavior from #1138 and #1607.
const CREATE_PROJECT_DIR_BY_DEFAULT: AgentFlags = { createProjectSkillsDirByDefault: true };

const universalAgent = (
  displayName: string,
  detect: DetectSource,
  globalSkillsDir: string | undefined = CANONICAL_GLOBAL_DIR,
  flags?: AgentFlags
): AgentSpec => [displayName, UNIVERSAL_SKILLS_DIR, globalSkillsDir, detect, flags];

const envHomeAgent = (
  displayName: string,
  defaultDirName: string,
  envVar: string,
  flags?: AgentFlags
): AgentSpec => {
  const baseDir = envOrHomeDir(envVar, defaultDirName);
  return [displayName, `${defaultDirName}/skills`, join(baseDir, 'skills'), baseDir, flags];
};

const existsInCwdOrHome =
  (projectRelPath: string, homeDirPath?: string, secondProjectRelPath?: string) =>
  (cwd = process.cwd()) =>
    existsSync(join(cwd, projectRelPath)) ||
    (homeDirPath ? existsSync(homeDirPath) : false) ||
    (secondProjectRelPath ? existsSync(join(cwd, secondProjectRelPath)) : false);

const projectOrHomeAgent = (displayName: string, dirName: string): AgentSpec => [
  displayName,
  `${dirName}/skills`,
  homePath(`${dirName}/skills`),
  existsInCwdOrHome(dirName, homePath(dirName)),
];

const homeAgent = (displayName: string, dirName: string, detect: DetectSource): AgentSpec => [
  displayName,
  `${dirName}/skills`,
  homePath(`${dirName}/skills`),
  detect,
];

function toDetectInstalled(detect: DetectSource): AgentConfig['detectInstalled'] {
  if (typeof detect === 'function') {
    return async (cwd) => detect(cwd);
  }
  if (typeof detect === 'string') {
    return async () => existsSync(detect);
  }
  return async () => detect.some((candidatePath) => existsSync(candidatePath));
}

const openclawConfigDirs = OPENCLAW_CONFIG_DIR_NAMES.map((dirName) => homePath(dirName));
const detectEve = (cwd = process.cwd()) =>
  existsSync(join(cwd, 'agent')) && packageJsonHasDependency(join(cwd, 'package.json'), 'eve');
const detectPromptScript = existsInCwdOrHome('.promptscript', undefined, 'promptscript.yaml');
const detectAstrBot = existsInCwdOrHome('data/skills', homePath('.astrbot'));

const AGENT_SPECS: Record<AgentType, AgentSpec> = {
  'aider-desk': ['AiderDesk'],
  amp: universalAgent('Amp', configPath('amp'), XDG_UNIVERSAL_GLOBAL_DIR),
  antigravity: universalAgent(
    'Antigravity',
    homePath('.gemini/antigravity'),
    ANTIGRAVITY_GLOBAL_DIR,
    ANTIGRAVITY_FLAGS
  ),
  'antigravity-cli': universalAgent(
    'Antigravity CLI',
    homePath('.gemini/antigravity-cli'),
    ANTIGRAVITY_GLOBAL_DIR,
    ANTIGRAVITY_FLAGS
  ),
  astrbot: ['AstrBot', 'data/skills', homePath('.astrbot/data/skills'), detectAstrBot],
  'autohand-code': envHomeAgent('Autohand Code CLI', '.autohand', 'AUTOHAND_HOME'),
  augment: ['Augment'],
  bob: ['IBM Bob'],
  'claude-code': envHomeAgent(
    'Claude Code',
    '.claude',
    'CLAUDE_CONFIG_DIR',
    CREATE_PROJECT_DIR_BY_DEFAULT
  ),
  openclaw: ['OpenClaw', 'skills', getOpenClawGlobalSkillsDir(), openclawConfigDirs],
  cline: universalAgent('Cline', homePath('.cline')),
  'codearts-agent': ['CodeArts Agent', '.codeartsdoer'],
  codebuddy: projectOrHomeAgent('CodeBuddy', '.codebuddy'),
  codemaker: ['Codemaker'],
  codestudio: ['Code Studio'],
  codex: universalAgent('Codex', [envOrHomeDir('CODEX_HOME', '.codex'), '/etc/codex']),
  'command-code': ['Command Code', '.commandcode'],
  continue: projectOrHomeAgent('Continue', '.continue'),
  cortex: [
    'Cortex Code',
    '.cortex/skills',
    homePath('.snowflake/cortex/skills'),
    homePath('.snowflake/cortex'),
  ],
  crush: ['Crush', '.crush/skills', homePath('.config/crush/skills'), homePath('.config/crush')],
  cursor: universalAgent('Cursor', homePath('.cursor'), homePath('.cursor/skills')),
  deepagents: universalAgent(
    'Deep Agents',
    homePath('.deepagents'),
    homePath('.deepagents/agent/skills'),
    HIDE_IN_UNIVERSAL_PROMPT
  ),
  devin: ['Devin for Terminal', '.devin/skills', configPath('devin/skills'), configPath('devin')],
  dexto: universalAgent(
    'Dexto',
    homePath('.dexto'),
    CANONICAL_GLOBAL_DIR,
    HIDE_IN_UNIVERSAL_PROMPT
  ),
  // Droid reads .agents/skills and ~/.agents/skills as compatibility locations, so installing
  // there avoids defining the same skill twice. globalSkillsDir stays on ~/.factory/skills so
  // `remove` still cleans up skills placed there by earlier versions.
  droid: universalAgent('Droid', homePath('.factory'), homePath('.factory/skills')),
  eve: ['Eve', 'agent/skills', undefined, detectEve],
  firebender: universalAgent(
    'Firebender',
    homePath('.firebender'),
    homePath('.firebender/skills'),
    HIDE_IN_UNIVERSAL_PROMPT
  ),
  forgecode: ['ForgeCode', '.forge'],
  // fx discovers the shared .agents/skills roots natively alongside its own .fx/skills roots.
  fx: universalAgent('fx', homePath('.fx')),
  'gemini-cli': universalAgent('Gemini CLI', homePath('.gemini'), homePath('.gemini/skills')),
  'github-copilot': universalAgent(
    'GitHub Copilot',
    homePath('.copilot'),
    homePath('.copilot/skills')
  ),
  goose: ['Goose', '.goose/skills', configPath('goose/skills'), configPath('goose')],
  grok: envHomeAgent('Grok Build', '.grok', 'GROK_HOME'),
  'hermes-agent': envHomeAgent('Hermes Agent', '.hermes', 'HERMES_HOME'),
  'inference-sh': ['inference.sh', '.inferencesh'],
  jazz: projectOrHomeAgent('Jazz', '.jazz'),
  junie: ['Junie'],
  'iflow-cli': ['iFlow CLI', '.iflow'],
  // `.kilocode` is the legacy config directory, kept here so existing installs are still detected.
  kilo: universalAgent(
    'Kilo Code',
    [homePath('.kilo'), homePath('.kilocode')],
    homePath('.kilo/skills')
  ),
  kimchi: [
    'Kimchi',
    '.kimchi/skills',
    homePath('.config/kimchi/harness/skills'),
    () => isKimchiInstalled(),
  ],
  'kimi-code-cli': universalAgent('Kimi Code CLI', [homePath('.kimi-code'), homePath('.kimi')]),
  'kiro-cli': ['Kiro CLI', '.kiro'],
  kode: ['Kode'],
  lingma: ['Lingma'],
  loaf: universalAgent('Loaf', homePath('.loaf'), CANONICAL_GLOBAL_DIR, HIDE_IN_UNIVERSAL_PROMPT),
  mcpjam: ['MCPJam'],
  'minimax-code': homeAgent('MiniMax Code', '.minimax', () => isMiniMaxCodeInstalled()),
  'mistral-vibe': envHomeAgent('Mistral Vibe', '.vibe', 'VIBE_HOME'),
  moxby: ['Moxby'],
  mux: ['Mux'],
  opencode: universalAgent('OpenCode', configPath('opencode'), configPath('opencode/skills')),
  openhands: ['OpenHands'],
  ona: ['Ona'],
  // Pi natively reads `.agents/skills/` from cwd through ancestors and `~/.agents/skills/` globally.
  pi: universalAgent('Pi', homePath('.pi/agent')),
  'posit-assistant': homeAgent('Posit Assistant', '.posit/assistant', () =>
    isPositAssistantInstalled()
  ),
  qoder: ['Qoder'],
  'qoder-cn': ['Qoder CN', '.qoder/skills', homePath('.qoder-cn/skills'), homePath('.qoder-cn')],
  'qwen-code': ['Qwen Code', '.qwen'],
  replit: universalAgent(
    'Replit',
    existsInCwdOrHome('.replit'),
    XDG_UNIVERSAL_GLOBAL_DIR,
    HIDE_IN_UNIVERSAL_LIST
  ),
  reasonix: ['Reasonix', '.reasonix/skills', join(reasonixHome, 'skills'), reasonixHome],
  rovodev: ['Rovo Dev'],
  roo: ['Roo Code'],
  'sarvam-code': universalAgent(
    'Sarvam Code',
    envOrHomeDir('SARVAM_HOME', '.sarvam'),
    CANONICAL_GLOBAL_DIR,
    HIDE_IN_UNIVERSAL_PROMPT
  ),
  'tabnine-cli': homeAgent('Tabnine CLI', '.tabnine/agent', homePath('.tabnine')),
  terramind: ['Terramind'],
  tinycloud: ['Tinycloud'],
  trae: ['Trae'],
  'trae-cn': ['Trae CN', '.trae/skills', homePath('.trae-cn/skills'), homePath('.trae-cn')],
  warp: universalAgent('Warp', homePath('.warp')),
  windsurf: [
    'Windsurf',
    '.windsurf/skills',
    homePath('.codeium/windsurf/skills'),
    homePath('.codeium/windsurf'),
  ],
  zed: universalAgent('Zed', zedConfigPaths),
  zcode: homeAgent('ZCode', '.zcode', () => isZCodeInstalled()),
  zencoder: ['Zencoder'],
  zenflow: ['Zenflow', '.zencoder'],
  neovate: ['Neovate'],
  pochi: ['Pochi'],
  promptscript: [
    'PromptScript',
    UNIVERSAL_SKILLS_DIR,
    undefined,
    detectPromptScript,
    HIDE_IN_UNIVERSAL_PROMPT,
  ],
  adal: ['AdaL'],
  universal: universalAgent(
    'Universal',
    () => false,
    XDG_UNIVERSAL_GLOBAL_DIR,
    HIDE_IN_UNIVERSAL_LIST
  ),
};

function buildAgentConfig(name: AgentType, spec: AgentSpec): AgentConfig {
  if (spec.length <= 2) {
    const [displayName, dirName = `.${name}`] = spec;
    return {
      name,
      displayName,
      skillsDir: `${dirName}/skills`,
      globalSkillsDir: homePath(`${dirName}/skills`),
      detectInstalled: toDetectInstalled(homePath(dirName)),
    };
  }

  const [displayName, skillsDir, globalSkillsDir, detect, flags] = spec as FullAgentSpec;
  return {
    name,
    displayName,
    skillsDir,
    globalSkillsDir,
    ...flags,
    detectInstalled: toDetectInstalled(detect),
  };
}

export const agents = Object.fromEntries(
  (Object.entries(AGENT_SPECS) as [AgentType, AgentSpec][]).map(([name, spec]) => [
    name,
    buildAgentConfig(name, spec),
  ])
) as Record<AgentType, AgentConfig>;

// Project skill dirs from before these agents moved to the universal `.agents/skills`.
// Existing skill repositories still publish skills there.
const LEGACY_AGENT_PROJECT_SKILL_DIRS = [
  '.cline/skills',
  '.codex/skills',
  '.factory/skills',
  '.github/skills',
  '.kilo/skills',
  '.kilocode/skills',
  '.opencode/skills',
  '.pi/skills',
];

/** Agent project skill dirs searched during discovery. The root `skills/` dir is handled separately. */
export const AGENT_PROJECT_SKILL_DIRS = [
  ...new Set([
    ...Object.values(agents).map((agent) => agent.skillsDir),
    ...LEGACY_AGENT_PROJECT_SKILL_DIRS,
  ]),
]
  .filter((dir) => dir !== 'skills')
  .sort();

/**
 * Directory (relative to an Eve project root) that holds subagents.
 * Each subagent owns its own skills at `agent/subagents/<name>/skills`,
 * mirroring the root agent's `agent/skills`.
 */
export const EVE_SUBAGENTS_DIR = join('agent', 'subagents');

const agentEntries = () => Object.entries(agents) as [AgentType, AgentConfig][];

function filterAgents(predicate: (config: AgentConfig) => boolean): AgentType[] {
  return agentEntries()
    .filter(([, config]) => predicate(config))
    .map(([agentType]) => agentType);
}

export async function detectInstalledAgents(cwd = process.cwd()): Promise<AgentType[]> {
  const results = await Promise.all(
    agentEntries().map(async ([agentType, config]) =>
      (await config.detectInstalled(cwd)) ? agentType : null
    )
  );
  return results.filter((agentType): agentType is AgentType => agentType !== null);
}

/**
 * Discover the names of Eve subagents in a project.
 *
 * Eve supports subagents that each have their own skills directory at
 * `agent/subagents/<name>/skills`. Returns the `<name>` of every subagent
 * directory found under `agent/subagents/`, sorted alphabetically.
 */
export function getEveSubagents(cwd = process.cwd()): string[] {
  const subagentsDir = join(cwd, EVE_SUBAGENTS_DIR);
  if (!existsSync(subagentsDir)) return [];
  try {
    return readdirSync(subagentsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

/** Check if an agent uses the universal .agents/skills directory. */
export function isUniversalAgent(type: AgentType): boolean {
  return agents[type].skillsDir === UNIVERSAL_SKILLS_DIR;
}

/**
 * Check if an agent reads the canonical ~/.agents/skills directory for global
 * installs, so a global install needs nothing in its own globalSkillsDir.
 */
export function readsCanonicalGlobally(type: AgentType): boolean {
  return isUniversalAgent(type) && agents[type].globalReadsCanonical !== false;
}

/**
 * Returns agents that use the universal .agents/skills directory.
 * These agents share a common skill location and don't need symlinks.
 * Agents with showInUniversalList: false are excluded.
 */
export function getUniversalAgents(): AgentType[] {
  return filterAgents(
    (config) => config.skillsDir === UNIVERSAL_SKILLS_DIR && config.showInUniversalList !== false
  );
}

/**
 * Returns the subset of universal agents shown in the interactive locked section.
 * All universal agents are still installed; this only keeps the prompt readable.
 */
export function getVisibleUniversalAgents(): AgentType[] {
  return filterAgents(
    (config) =>
      config.skillsDir === UNIVERSAL_SKILLS_DIR &&
      config.showInUniversalList !== false &&
      config.showInUniversalPrompt !== false
  );
}

/**
 * Returns agents that use agent-specific skill directories (not universal).
 * These agents need symlinks from the canonical .agents/skills location.
 */
export function getNonUniversalAgents(): AgentType[] {
  return filterAgents((config) => config.skillsDir !== UNIVERSAL_SKILLS_DIR);
}
