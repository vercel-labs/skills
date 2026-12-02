import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Agent definitions resolve home folders (`homedir()`, CLAUDE_CONFIG_DIR, CODEX_HOME, ...)
// once, when they are imported. Tests that stub HOME afterwards would still write into the
// developer's real agent folders, so point every test worker at a throwaway home first.
const home = mkdtempSync(join(tmpdir(), 'skills-test-home-'));
process.env.HOME = home;
process.env.USERPROFILE = home;

for (const key of [
  'APPDATA',
  'LOCALAPPDATA',
  'AUTOHAND_HOME',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'FLATPAK_XDG_CONFIG_HOME',
  'GROK_HOME',
  'HERMES_HOME',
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
