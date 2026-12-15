import { createColors } from 'picocolors';

/**
 * Central ANSI color and cursor-control gate (enforced by color.test.ts; avoid raw `\x1b[` elsewhere).
 * Follows https://no-color.org without picocolors' win32 always-on shortcut (which leaks into pipes).
 * Cursor/line control stays disabled in pipes even when color is forced.
 */
const env = process.env;
const argv = process.argv;
const isTTY = process.stdout.isTTY === true;

export const colorEnabled =
  !(env.NO_COLOR || argv.includes('--no-color')) &&
  !!(env.FORCE_COLOR || argv.includes('--color') || env.CI || (isTTY && env.TERM !== 'dumb'));

export const pc = createColors(colorEnabled);

const sgr = (code: string): string => (colorEnabled ? `\x1b[${code}m` : '');

export const RESET = sgr('0');
export const BOLD = sgr('1');
// 256-color grays visible on light and dark backgrounds
export const DIM = sgr('38;5;102');
export const TEXT = sgr('38;5;145');
export const CYAN = sgr('36');
export const YELLOW = sgr('33');

// 256-color middle grays (lighter -> darker) for the logo gradient
export const GRAYS = [250, 248, 245, 243, 240, 238].map((code) => sgr(`38;5;${code}`));

/** Returns the cursor to column 0 and erases the line; empty when not a TTY. */
export const CLEAR_LINE = isTTY ? '\r\x1b[K' : '';
