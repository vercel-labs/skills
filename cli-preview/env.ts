/**
 * Deterministic color and Unicode environment bootstrap for CLI preview rendering.
 * Must be imported before any `src/` or `@clack/prompts` modules so their
 * import-time color/Unicode detection stays consistent in non-TTY and CI runs.
 */
delete process.env.NO_COLOR;
process.env.FORCE_COLOR = '1';
process.env.WT_SESSION ??= '1';
if (!process.env.TERM || process.env.TERM === 'dumb' || process.env.TERM === 'linux') {
  process.env.TERM = 'xterm-256color';
}
