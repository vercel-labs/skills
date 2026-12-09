import { createColors } from 'picocolors';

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
export const DIM = sgr('38;5;102');
export const TEXT = sgr('38;5;145');
export const CYAN = sgr('36');
export const YELLOW = sgr('33');
export const GRAYS = [250, 248, 245, 243, 240, 238].map((n) => sgr(`38;5;${n}`));
export const CLEAR_LINE = isTTY ? '\r\x1b[K' : '';
