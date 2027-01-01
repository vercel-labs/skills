import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Agent definitions resolve home folders (`homedir()`, CLAUDE_CONFIG_DIR, CODEX_HOME, ...)
// once, when they are imported. Tests that stub HOME afterwards would still write into the
// developer's real agent folders, so point every test worker at a throwaway home first.
// On Windows the system temp folder sits under AppData, which would leak into every agent
// path and break tests that check paths are not platform-specific, so use a git-ignored
// cache folder in the workspace there instead.
const base =
  process.platform === 'win32' ? join(process.cwd(), 'node_modules', '.cache') : tmpdir();
mkdirSync(base, { recursive: true });
const home = mkdtempSync(join(base, 'skills-test-home-'));
process.env.HOME = home;
process.env.USERPROFILE = home;

for (const key of [
  'APPDATA',
  'LOCALAPPDATA',
  'ASTRBOT_ROOT',
  'AUTOHAND_HOME',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'FLATPAK_XDG_CONFIG_HOME',
  'GROK_HOME',
  'HERMES_DATA_DIR_SUFFIX',
  'HERMES_HOME',
  'OPENCLAW_HOME',
  'OPENCLAW_STATE_DIR',
  'QWEN_HOME',
  'REASONIX_HOME',
  'SARVAM_HOME',
  'VIBE_HOME',
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
]) {
  delete process.env[key];
}
