import { homedir, platform } from 'os';
import { join } from 'path';
import { existsSync, readFileSync, readdirSync } from 'fs';
import { xdgConfig } from 'xdg-basedir';
import type { AgentConfig, AgentType } from '../types.ts';

const home = homedir();
const configHome = xdgConfig ?? join(home, '.config');
const h = (...p: string[]) => join(home, ...p);
const cfg = (...p: string[]) => join(configHome, ...p);
const envHome = (k: string, d: string) => process.env[k]?.trim() || h(d);
const reasonixHome =
  process.env.REASONIX_HOME?.trim() ||
  (platform() === 'win32'
    ? join(process.env.APPDATA?.trim() || h('AppData', 'Roaming'), 'reasonix')
    : h('.reasonix'));
const zedPaths = [
  cfg('zed'),
  ...(process.env.APPDATA?.trim() ? [join(process.env.APPDATA.trim(), 'Zed')] : []),
  ...(process.env.FLATPAK_XDG_CONFIG_HOME?.trim()
    ? [join(process.env.FLATPAK_XDG_CONFIG_HOME.trim(), 'zed')]
    : []),
];

function hasDep(pkgPath: string, dep: string): boolean {
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as {
      dependencies?: Record<string, unknown>;
      devDependencies?: Record<string, unknown>;
    };
    return !!(pkg.dependencies?.[dep] || pkg.devDependencies?.[dep]);
  } catch {
    return false;
  }
}

type PathCheck = (path: string) => boolean;
export function getOpenClawGlobalSkillsDir(hd = home, ex: PathCheck = existsSync) {
  const d = ['.openclaw', '.clawdbot', '.moltbot'].find((p) => ex(join(hd, p))) ?? '.openclaw';
  return join(hd, `${d}/skills`);
}
export const isZCodeInstalled = (hd = home, ex: PathCheck = existsSync) =>
  ex(join(hd, '.zcode')) || ex('/Applications/ZCode.app');
export const isKimchiInstalled = (hd = home, ex: PathCheck = existsSync) =>
  ex(join(hd, '.config', 'kimchi'));
export const isMiniMaxCodeInstalled = (hd = home, ex: PathCheck = existsSync) =>
  ex(join(hd, '.minimax')) || ex('/Applications/MiniMax Code.app');
export const isPositAssistantInstalled = (hd = home, ex: PathCheck = existsSync) =>
  ex(join(hd, '.posit/assistant')) || ex(join(hd, '.positai'));

type Detect = string | string[] | ((cwd?: string) => boolean | Promise<boolean>);
type Flags = Pick<
  AgentConfig,
  | 'showInUniversalList'
  | 'showInUniversalPrompt'
  | 'globalReadsCanonical'
  | 'createProjectSkillsDirByDefault'
>;
type FullSpec = [string, string, string | undefined, Detect, Flags?];
type Spec = [string, string?] | FullSpec;

const U = '.agents/skills';
const HU = h(U);
const CU = cfg('agents/skills');
const AG = h('.gemini/config/skills');
const HP: Flags = { showInUniversalPrompt: false };
const HL: Flags = { showInUniversalList: false };
const NG: Flags = { globalReadsCanonical: false, showInUniversalPrompt: false };
const CD: Flags = { createProjectSkillsDirByDefault: true };
const u = (l: string, det: Detect, g: string | undefined = HU, f?: Flags): Spec => [
  l,
  U,
  g,
  det,
  f,
];
const envS = (l: string, dir: string, key: string, f?: Flags): Spec => {
  const base = envHome(key, dir);
  return [l, `${dir}/skills`, join(base, 'skills'), base, f];
};
const hasCwd =
  (rel: string, hp?: string, rel2?: string) =>
  (cwd = process.cwd()) =>
    existsSync(join(cwd, rel)) ||
    (hp ? existsSync(hp) : false) ||
    (rel2 ? existsSync(join(cwd, rel2)) : false);
const cwdS = (l: string, d: string): Spec => [l, `${d}/skills`, h(`${d}/skills`), hasCwd(d, h(d))];
const hs = (l: string, d: string, det: Detect): Spec => [l, `${d}/skills`, h(`${d}/skills`), det];
const toDetect = (d: Detect): AgentConfig['detectInstalled'] =>
  typeof d === 'function'
    ? async (cwd) => d(cwd)
    : typeof d === 'string'
      ? async () => existsSync(d)
      : async () => d.some((p) => existsSync(p));
const openclawDirs = ['.openclaw', '.clawdbot', '.moltbot'].map((d) => h(d));
const eveDetect = (cwd = process.cwd()) =>
  existsSync(join(cwd, 'agent')) && hasDep(join(cwd, 'package.json'), 'eve');
const psDetect = hasCwd('.promptscript', undefined, 'promptscript.yaml');
const astDetect = hasCwd('data/skills', h('.astrbot'));

const AGENT_SPECS: Record<AgentType, Spec> = {
  'aider-desk': ['AiderDesk'],
  amp: u('Amp', cfg('amp'), CU),
  antigravity: u('Antigravity', h('.gemini/antigravity'), AG, NG),
  'antigravity-cli': u('Antigravity CLI', h('.gemini/antigravity-cli'), AG, NG),
  astrbot: ['AstrBot', 'data/skills', h('.astrbot/data/skills'), astDetect],
  'autohand-code': envS('Autohand Code CLI', '.autohand', 'AUTOHAND_HOME'),
  augment: ['Augment'],
  bob: ['IBM Bob'],
  'claude-code': envS('Claude Code', '.claude', 'CLAUDE_CONFIG_DIR', CD),
  openclaw: ['OpenClaw', 'skills', getOpenClawGlobalSkillsDir(), openclawDirs],
  cline: u('Cline', h('.cline')),
  'codearts-agent': ['CodeArts Agent', '.codeartsdoer'],
  codebuddy: cwdS('CodeBuddy', '.codebuddy'),
  codemaker: ['Codemaker'],
  codestudio: ['Code Studio'],
  codex: u('Codex', [envHome('CODEX_HOME', '.codex'), '/etc/codex']),
  'command-code': ['Command Code', '.commandcode'],
  continue: cwdS('Continue', '.continue'),
  cortex: ['Cortex Code', '.cortex/skills', h('.snowflake/cortex/skills'), h('.snowflake/cortex')],
  crush: ['Crush', '.crush/skills', h('.config/crush/skills'), h('.config/crush')],
  cursor: u('Cursor', h('.cursor'), h('.cursor/skills')),
  deepagents: u('Deep Agents', h('.deepagents'), h('.deepagents/agent/skills'), HP),
  devin: ['Devin for Terminal', '.devin/skills', cfg('devin/skills'), cfg('devin')],
  dexto: u('Dexto', h('.dexto'), HU, HP),
  droid: u('Droid', h('.factory'), h('.factory/skills')),
  eve: ['Eve', 'agent/skills', undefined, eveDetect],
  firebender: u('Firebender', h('.firebender'), h('.firebender/skills'), HP),
  forgecode: ['ForgeCode', '.forge'],
  fx: u('fx', h('.fx')),
  'gemini-cli': u('Gemini CLI', h('.gemini'), h('.gemini/skills')),
  'github-copilot': u('GitHub Copilot', h('.copilot'), h('.copilot/skills')),
  goose: ['Goose', '.goose/skills', cfg('goose/skills'), cfg('goose')],
  grok: envS('Grok Build', '.grok', 'GROK_HOME'),
  'hermes-agent': envS('Hermes Agent', '.hermes', 'HERMES_HOME'),
  'inference-sh': ['inference.sh', '.inferencesh'],
  jazz: cwdS('Jazz', '.jazz'),
  junie: ['Junie'],
  'iflow-cli': ['iFlow CLI', '.iflow'],
  kilo: u('Kilo Code', [h('.kilo'), h('.kilocode')], h('.kilo/skills')),
  kimchi: [
    'Kimchi',
    '.kimchi/skills',
    h('.config/kimchi/harness/skills'),
    () => isKimchiInstalled(),
  ],
  'kimi-code-cli': u('Kimi Code CLI', [h('.kimi-code'), h('.kimi')]),
  'kiro-cli': ['Kiro CLI', '.kiro'],
  kode: ['Kode'],
  lingma: ['Lingma'],
  loaf: u('Loaf', h('.loaf'), HU, HP),
  mcpjam: ['MCPJam'],
  'minimax-code': hs('MiniMax Code', '.minimax', () => isMiniMaxCodeInstalled()),
  'mistral-vibe': envS('Mistral Vibe', '.vibe', 'VIBE_HOME'),
  moxby: ['Moxby'],
  mux: ['Mux'],
  opencode: u('OpenCode', cfg('opencode'), cfg('opencode/skills')),
  openhands: ['OpenHands'],
  ona: ['Ona'],
  pi: u('Pi', h('.pi/agent')),
  'posit-assistant': hs('Posit Assistant', '.posit/assistant', () => isPositAssistantInstalled()),
  qoder: ['Qoder'],
  'qoder-cn': ['Qoder CN', '.qoder/skills', h('.qoder-cn/skills'), h('.qoder-cn')],
  'qwen-code': ['Qwen Code', '.qwen'],
  replit: u('Replit', hasCwd('.replit'), CU, HL),
  reasonix: ['Reasonix', '.reasonix/skills', join(reasonixHome, 'skills'), reasonixHome],
  rovodev: ['Rovo Dev'],
  roo: ['Roo Code'],
  'sarvam-code': u('Sarvam Code', envHome('SARVAM_HOME', '.sarvam'), HU, HP),
  'tabnine-cli': hs('Tabnine CLI', '.tabnine/agent', h('.tabnine')),
  terramind: ['Terramind'],
  tinycloud: ['Tinycloud'],
  trae: ['Trae'],
  'trae-cn': ['Trae CN', '.trae/skills', h('.trae-cn/skills'), h('.trae-cn')],
  warp: u('Warp', h('.warp')),
  windsurf: ['Windsurf', '.windsurf/skills', h('.codeium/windsurf/skills'), h('.codeium/windsurf')],
  zed: u('Zed', zedPaths),
  zcode: hs('ZCode', '.zcode', () => isZCodeInstalled()),
  zencoder: ['Zencoder'],
  zenflow: ['Zenflow', '.zencoder'],
  neovate: ['Neovate'],
  pochi: ['Pochi'],
  promptscript: ['PromptScript', U, undefined, psDetect, HP],
  adal: ['AdaL'],
  universal: u('Universal', () => false, CU, HL),
};

export const agents = Object.fromEntries(
  (Object.entries(AGENT_SPECS) as [AgentType, Spec][]).map(([name, spec]) => {
    const dir = spec.length <= 2 ? (spec[1] ?? `.${name}`) : '';
    const [displayName, skillsDir, globalSkillsDir, detect, flags] = (
      spec.length <= 2 ? [spec[0], `${dir}/skills`, h(`${dir}/skills`), h(dir)] : spec
    ) as FullSpec;
    return [
      name,
      {
        name,
        displayName,
        skillsDir,
        globalSkillsDir,
        ...flags,
        detectInstalled: toDetect(detect),
      },
    ];
  })
) as Record<AgentType, AgentConfig>;

const LEGACY_DIRS = '.cline .codex .factory .github .kilo .kilocode .opencode .pi'
  .split(' ')
  .map((d) => `${d}/skills`);
export const AGENT_PROJECT_SKILL_DIRS = [
  ...new Set([...Object.values(agents).map((a) => a.skillsDir), ...LEGACY_DIRS]),
]
  .filter((dir) => dir !== 'skills')
  .sort();
export const EVE_SUBAGENTS_DIR = join('agent', 'subagents');

const agentEntries = () => Object.entries(agents) as [AgentType, AgentConfig][];
const filterAgents = (pred: (c: AgentConfig) => boolean) =>
  agentEntries()
    .filter(([, c]) => pred(c))
    .map(([t]) => t);
export async function detectInstalledAgents(cwd = process.cwd()): Promise<AgentType[]> {
  const res = await Promise.all(
    agentEntries().map(async ([t, c]) => ((await c.detectInstalled(cwd)) ? t : null))
  );
  return res.filter((t): t is AgentType => t !== null);
}
export function getEveSubagents(cwd = process.cwd()): string[] {
  const dir = join(cwd, EVE_SUBAGENTS_DIR);
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}
export const isUniversalAgent = (type: AgentType) => agents[type].skillsDir === U;
export const readsCanonicalGlobally = (type: AgentType) =>
  isUniversalAgent(type) && agents[type].globalReadsCanonical !== false;
export const getUniversalAgents = () =>
  filterAgents((c) => c.skillsDir === U && c.showInUniversalList !== false);
export const getVisibleUniversalAgents = () =>
  filterAgents(
    (c) => c.skillsDir === U && c.showInUniversalList !== false && c.showInUniversalPrompt !== false
  );
export const getNonUniversalAgents = () => filterAgents((c) => c.skillsDir !== U);
