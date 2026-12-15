import { stripVTControlCharacters } from 'node:util';

export interface AnsiStyle {
  fg?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  inverse?: boolean;
  strikethrough?: boolean;
}

export interface StyledSpan {
  text: string;
  style: AnsiStyle;
  columns: number;
}

export interface StyledLine {
  spans: StyledSpan[];
  columns: number;
}

export const TERMINAL_THEME = {
  background: '#0d1117',
  titlebar: '#161b22',
  border: '#30363d',
  foreground: '#e6edf3',
  muted: '#8b949e',
  accent: '#58a6ff',
} as const;

/** GitHub Dark-inspired ANSI 16-color palette tuned for contrast on `#0d1117`. */
const ANSI_16: readonly string[] = [
  '#0d1117', // 0 black (high contrast on colored badges like bgCyan)
  '#ff7b72', // 1 red
  '#3fb950', // 2 green
  '#d29922', // 3 yellow
  '#58a6ff', // 4 blue
  '#bc8cff', // 5 magenta
  '#39c5cf', // 6 cyan
  '#b1bac4', // 7 white
  '#6e7681', // 8 bright black / gray
  '#ffa198', // 9 bright red
  '#56d364', // 10 bright green
  '#e3b341', // 11 bright yellow
  '#79c0ff', // 12 bright blue
  '#d2a8ff', // 13 bright magenta
  '#56d4dd', // 14 bright cyan
  '#f0f6fc', // 15 bright white
];

function hexByte(value: number): string {
  return Math.max(0, Math.min(255, Math.round(value)))
    .toString(16)
    .padStart(2, '0');
}

export function rgbToHex(r: number, g: number, b: number): string {
  return `#${hexByte(r)}${hexByte(g)}${hexByte(b)}`;
}

/** Convert an xterm 256-color index (0-255) to a hex color string. */
export function ansi256ToHex(index: number): string {
  const n = Math.max(0, Math.min(255, Math.trunc(index)));
  if (n < 16) return ANSI_16[n]!;
  if (n < 232) {
    const offset = n - 16;
    const b = offset % 6;
    const g = Math.floor(offset / 6) % 6;
    const r = Math.floor(offset / 36);
    const levels = [0, 95, 135, 175, 215, 255];
    return rgbToHex(levels[r]!, levels[g]!, levels[b]!);
  }
  const gray = 8 + (n - 232) * 10;
  return rgbToHex(gray, gray, gray);
}

/** Approximate monospace cell width for a single Unicode code point. */
export function charCellWidth(ch: string): number {
  const code = ch.codePointAt(0);
  if (code === undefined || code === 0) return 0;
  // Combining diacritical marks and variation selectors take 0 cells.
  if ((code >= 0x0300 && code <= 0x036f) || (code >= 0xfe00 && code <= 0xfe0f) || code === 0x200d) {
    return 0;
  }
  const wide =
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x231a && code <= 0x231b) ||
    (code >= 0x2329 && code <= 0x232a) ||
    (code >= 0x23e9 && code <= 0x23ec) ||
    code === 0x23f0 ||
    code === 0x23f3 ||
    (code >= 0x25fd && code <= 0x25fe) ||
    (code >= 0x2614 && code <= 0x2615) ||
    (code >= 0x2648 && code <= 0x2653) ||
    code === 0x267f ||
    code === 0x2693 ||
    code === 0x26a1 ||
    (code >= 0x26aa && code <= 0x26ab) ||
    (code >= 0x26bd && code <= 0x26be) ||
    (code >= 0x26c4 && code <= 0x26c5) ||
    code === 0x26ce ||
    code === 0x26d4 ||
    code === 0x26ea ||
    (code >= 0x26f2 && code <= 0x26f3) ||
    code === 0x26f5 ||
    code === 0x26fa ||
    code === 0x26fd ||
    code === 0x2705 ||
    (code >= 0x270a && code <= 0x270b) ||
    code === 0x2728 ||
    code === 0x274c ||
    code === 0x274e ||
    (code >= 0x2753 && code <= 0x2755) ||
    code === 0x2757 ||
    (code >= 0x2795 && code <= 0x2797) ||
    code === 0x27b0 ||
    code === 0x27bf ||
    (code >= 0x2b1b && code <= 0x2b1c) ||
    code === 0x2b50 ||
    code === 0x2b55 ||
    (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
    (code >= 0xa960 && code <= 0xa97c) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe10 && code <= 0xfe19) ||
    (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f000 && code <= 0x1f9ff);
  return wide ? 2 : 1;
}

export function stringCellWidth(text: string): number {
  let total = 0;
  for (const ch of text) {
    total += charCellWidth(ch);
  }
  return total;
}

export function stripAnsi(input: string): string {
  return stripVTControlCharacters(input);
}

/** Internal SGR representation preserving original SGR parameters for round-trip serialization. */
interface RawColor {
  kind: 'ansi16' | 'ansi256' | 'rgb';
  code?: number;
  r?: number;
  g?: number;
  b?: number;
}

interface RawStyle {
  fg?: RawColor;
  bg?: RawColor;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  inverse?: boolean;
  strikethrough?: boolean;
}

function rawColorToHex(color: RawColor | undefined): string | undefined {
  if (!color) return undefined;
  if (color.kind === 'ansi16') return ANSI_16[color.code ?? 0];
  if (color.kind === 'ansi256') return ansi256ToHex(color.code ?? 0);
  return rgbToHex(color.r ?? 0, color.g ?? 0, color.b ?? 0);
}

function rawStyleToAnsiStyle(raw: RawStyle): AnsiStyle {
  const style: AnsiStyle = {};
  const fg = rawColorToHex(raw.fg);
  const bg = rawColorToHex(raw.bg);
  if (fg) style.fg = fg;
  if (bg) style.bg = bg;
  if (raw.bold) style.bold = true;
  if (raw.dim) style.dim = true;
  if (raw.italic) style.italic = true;
  if (raw.underline) style.underline = true;
  if (raw.inverse) style.inverse = true;
  if (raw.strikethrough) style.strikethrough = true;
  return style;
}

function rawColorToSgr(color: RawColor, isBg: boolean): string {
  if (color.kind === 'ansi16') {
    const idx = color.code ?? 0;
    if (idx < 8) return String((isBg ? 40 : 30) + idx);
    return String((isBg ? 100 : 90) + (idx - 8));
  }
  if (color.kind === 'ansi256') {
    return `${isBg ? 48 : 38};5;${color.code ?? 0}`;
  }
  return `${isBg ? 48 : 38};2;${color.r ?? 0};${color.g ?? 0};${color.b ?? 0}`;
}

function rawStyleToSgrCodes(style: RawStyle): string {
  const parts: string[] = [];
  if (style.bold) parts.push('1');
  if (style.dim) parts.push('2');
  if (style.italic) parts.push('3');
  if (style.underline) parts.push('4');
  if (style.inverse) parts.push('7');
  if (style.strikethrough) parts.push('9');
  if (style.fg) parts.push(rawColorToSgr(style.fg, false));
  if (style.bg) parts.push(rawColorToSgr(style.bg, true));
  return parts.join(';');
}

function rawColorsEqual(a?: RawColor, b?: RawColor): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.kind === b.kind && a.code === b.code && a.r === b.r && a.g === b.g && a.b === b.b;
}

function rawStylesEqual(a: RawStyle, b: RawStyle): boolean {
  return (
    rawColorsEqual(a.fg, b.fg) &&
    rawColorsEqual(a.bg, b.bg) &&
    Boolean(a.bold) === Boolean(b.bold) &&
    Boolean(a.dim) === Boolean(b.dim) &&
    Boolean(a.italic) === Boolean(b.italic) &&
    Boolean(a.underline) === Boolean(b.underline) &&
    Boolean(a.inverse) === Boolean(b.inverse) &&
    Boolean(a.strikethrough) === Boolean(b.strikethrough)
  );
}

function isEmptyStyle(style: RawStyle): boolean {
  return (
    !style.fg &&
    !style.bg &&
    !style.bold &&
    !style.dim &&
    !style.italic &&
    !style.underline &&
    !style.inverse &&
    !style.strikethrough
  );
}

function hasVisibleBlankStyle(style: RawStyle): boolean {
  return Boolean(style.bg || style.inverse || style.underline || style.strikethrough);
}

function applySgrParamString(current: RawStyle, rawParams: string): RawStyle {
  const next: RawStyle = { ...current };
  // Normalize colon subparameters (`38:5:102`, `38:2::R:G:B`) into a flat token list.
  const tokens = rawParams === '' ? [0] : rawParams.split(';').map((part) => part.trim());

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (typeof token === 'string' && token.includes(':')) {
      const sub = token.split(':').map((n) => (n === '' ? 0 : Number.parseInt(n, 10)));
      const head = sub[0];
      if ((head === 38 || head === 48) && sub[1] === 5 && sub[2] !== undefined) {
        const color: RawColor = { kind: 'ansi256', code: sub[2] };
        if (head === 38) next.fg = color;
        else next.bg = color;
      } else if ((head === 38 || head === 48) && sub[1] === 2) {
        // ITU T.416 allows either `38:2:R:G:B` or `38:2:colorspace:R:G:B`.
        const offset = sub.length >= 6 ? 3 : 2;
        const color: RawColor = {
          kind: 'rgb',
          r: sub[offset] ?? 0,
          g: sub[offset + 1] ?? 0,
          b: sub[offset + 2] ?? 0,
        };
        if (head === 38) next.fg = color;
        else next.bg = color;
      }
      continue;
    }

    const code = token === '' ? 0 : Number.parseInt(String(token), 10);
    if (Number.isNaN(code)) continue;

    if (code === 0) {
      delete next.fg;
      delete next.bg;
      delete next.bold;
      delete next.dim;
      delete next.italic;
      delete next.underline;
      delete next.inverse;
      delete next.strikethrough;
    } else if (code === 1) {
      next.bold = true;
    } else if (code === 2) {
      next.dim = true;
    } else if (code === 3) {
      next.italic = true;
    } else if (code === 4) {
      next.underline = true;
    } else if (code === 7) {
      next.inverse = true;
    } else if (code === 9) {
      next.strikethrough = true;
    } else if (code === 22) {
      delete next.bold;
      delete next.dim;
    } else if (code === 23) {
      delete next.italic;
    } else if (code === 24) {
      delete next.underline;
    } else if (code === 27) {
      delete next.inverse;
    } else if (code === 29) {
      delete next.strikethrough;
    } else if (code >= 30 && code <= 37) {
      next.fg = { kind: 'ansi16', code: code - 30 };
    } else if (code === 39) {
      delete next.fg;
    } else if (code >= 40 && code <= 47) {
      next.bg = { kind: 'ansi16', code: code - 40 };
    } else if (code === 49) {
      delete next.bg;
    } else if (code >= 90 && code <= 97) {
      next.fg = { kind: 'ansi16', code: code - 90 + 8 };
    } else if (code >= 100 && code <= 107) {
      next.bg = { kind: 'ansi16', code: code - 100 + 8 };
    } else if (code === 38 || code === 48) {
      const mode = Number.parseInt(String(tokens[i + 1] ?? ''), 10);
      if (mode === 5 && tokens[i + 2] !== undefined) {
        const colorIndex = Number.parseInt(String(tokens[i + 2]), 10);
        if (!Number.isNaN(colorIndex)) {
          const color: RawColor = { kind: 'ansi256', code: colorIndex };
          if (code === 38) next.fg = color;
          else next.bg = color;
        }
        i += 2;
      } else if (mode === 2 && tokens[i + 4] !== undefined) {
        const r = Number.parseInt(String(tokens[i + 2]), 10);
        const g = Number.parseInt(String(tokens[i + 3]), 10);
        const b = Number.parseInt(String(tokens[i + 4]), 10);
        if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
          const color: RawColor = { kind: 'rgb', r, g, b };
          if (code === 38) next.fg = color;
          else next.bg = color;
        }
        i += 4;
      }
    }
  }

  return next;
}

interface ScreenCell {
  char: string;
  width: number;
  style: RawStyle;
}

const BLANK_CELL: ScreenCell = { char: ' ', width: 1, style: {} };

/**
 * Resolve raw terminal output (including interactive redraws, `\r`, cursor movement,
 * line/screen erases, DEC private modes, and OSC sequences) into the final visible
 * terminal frame with canonical SGR ANSI escapes preserved.
 */
export function resolveTerminalFrame(raw: string): string {
  const rows: ScreenCell[][] = [[]];
  let row = 0;
  let col = 0;
  let style: RawStyle = {};

  const ensureRow = (r: number): ScreenCell[] => {
    while (rows.length <= r) rows.push([]);
    return rows[r]!;
  };

  const writeChar = (ch: string): void => {
    const line = ensureRow(row);
    const width = charCellWidth(ch);
    if (width === 0) {
      if (col > 0 && line[col - 1]) {
        line[col - 1] = { ...line[col - 1]!, char: line[col - 1]!.char + ch };
      }
      return;
    }

    while (line.length < col) line.push(BLANK_CELL);
    // If overwriting the trailing half of a wide char, blank its leading cell.
    if (line[col]?.width === 0 && col > 0) {
      line[col - 1] = BLANK_CELL;
    }
    line[col] = { char: ch, width, style: { ...style } };
    if (width === 2) {
      line[col + 1] = { char: '', width: 0, style: { ...style } };
      // If the wide char overwrote the start of another wide char at col + 1, blank col + 2.
      if (line[col + 2]?.width === 0) {
        line[col + 2] = BLANK_CELL;
      }
    } else if (line[col + 1]?.width === 0) {
      line[col + 1] = BLANK_CELL;
    }
    col += width;
  };

  let i = 0;
  while (i < raw.length) {
    const code = raw.charCodeAt(i);

    // ESC sequences
    if (code === 0x1b) {
      const next = raw[i + 1];

      // CSI: ESC [ ... final
      if (next === '[') {
        let j = i + 2;
        while (j < raw.length) {
          const c = raw.charCodeAt(j);
          if (c >= 0x40 && c <= 0x7e) break;
          j++;
        }
        if (j < raw.length) {
          const params = raw.slice(i + 2, j);
          const cmd = raw[j]!;
          i = j + 1;

          // Ignore DEC private mode toggles such as `\x1b[?25l` / `\x1b[?25h`.
          if (params.startsWith('?')) continue;

          if (cmd === 'm') {
            style = applySgrParamString(style, params);
            continue;
          }

          const num = (fallback: number): number => {
            const parsed = Number.parseInt(params.split(';')[0] ?? '', 10);
            return Number.isNaN(parsed) || parsed === 0 ? fallback : parsed;
          };

          switch (cmd) {
            case 'A': // CUU - cursor up
              row = Math.max(0, row - num(1));
              break;
            case 'B': // CUD - cursor down
              row += num(1);
              ensureRow(row);
              break;
            case 'C': // CUF - cursor forward
              col += num(1);
              break;
            case 'D': // CUB - cursor back
              col = Math.max(0, col - num(1));
              break;
            case 'E': // CNL - cursor next line
              row += num(1);
              col = 0;
              ensureRow(row);
              break;
            case 'F': // CPL - cursor previous line
              row = Math.max(0, row - num(1));
              col = 0;
              break;
            case 'G': // CHA - cursor horizontal absolute (1-based)
              col = Math.max(0, num(1) - 1);
              break;
            case 'H':
            case 'f': {
              const [rPart, cPart] = params.split(';');
              const targetRow = Number.parseInt(rPart ?? '', 10);
              const targetCol = Number.parseInt(cPart ?? '', 10);
              row = Math.max(0, (Number.isNaN(targetRow) ? 1 : targetRow) - 1);
              col = Math.max(0, (Number.isNaN(targetCol) ? 1 : targetCol) - 1);
              ensureRow(row);
              break;
            }
            case 'K': {
              const mode = params === '' ? 0 : Number.parseInt(params, 10);
              const line = ensureRow(row);
              if (mode === 0) {
                line.length = Math.min(line.length, col);
              } else if (mode === 1) {
                const limit = Math.min(line.length, col + 1);
                for (let k = 0; k < limit; k++) line[k] = BLANK_CELL;
              } else if (mode === 2) {
                rows[row] = [];
              }
              break;
            }
            case 'J': {
              const mode = params === '' ? 0 : Number.parseInt(params, 10);
              if (mode === 0) {
                const line = ensureRow(row);
                line.length = Math.min(line.length, col);
                rows.length = row + 1;
              } else if (mode === 1) {
                for (let r = 0; r < row; r++) rows[r] = [];
                const line = ensureRow(row);
                const limit = Math.min(line.length, col + 1);
                for (let k = 0; k < limit; k++) line[k] = BLANK_CELL;
              } else if (mode === 2 || mode === 3) {
                rows.length = 1;
                rows[0] = [];
                row = 0;
                col = 0;
              }
              break;
            }
            default:
              break;
          }
          continue;
        }
      }

      // OSC: ESC ] ... (BEL | ESC \)
      if (next === ']') {
        let j = i + 2;
        while (j < raw.length) {
          if (raw.charCodeAt(j) === 0x07) {
            j += 1;
            break;
          }
          if (raw.charCodeAt(j) === 0x1b && raw[j + 1] === '\\') {
            j += 2;
            break;
          }
          j++;
        }
        i = j;
        continue;
      }

      // Other 2-byte ESC sequence
      i += 2;
      continue;
    }

    if (code === 0x0d) {
      // CR
      if (raw.charCodeAt(i + 1) === 0x0a) {
        row += 1;
        col = 0;
        ensureRow(row);
        i += 2;
      } else {
        col = 0;
        i += 1;
      }
      continue;
    }

    if (code === 0x0a) {
      // LF
      row += 1;
      col = 0;
      ensureRow(row);
      i += 1;
      continue;
    }

    if (code === 0x08) {
      // Backspace
      col = Math.max(0, col - 1);
      i += 1;
      continue;
    }

    if (code === 0x09) {
      // Tab -> 2 spaces for deterministic terminal width
      const spaces = 8 - (col % 8);
      for (let s = 0; s < spaces; s++) writeChar(' ');
      i += 1;
      continue;
    }

    // Ignore other ASCII control chars
    if (code < 0x20 || code === 0x7f) {
      i += 1;
      continue;
    }

    // Handle surrogate pairs properly as one Unicode code point
    const cp = raw.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    writeChar(ch);
    i += ch.length;
  }

  // Trim trailing visually empty cells on each line while preserving styled spaces (e.g. inverse cursor).
  const serializedRows = rows.map((line) => {
    let end = line.length;
    while (end > 0) {
      const cell = line[end - 1]!;
      if (cell.width === 0) {
        end--;
        continue;
      }
      if (cell.char === ' ' && !hasVisibleBlankStyle(cell.style)) {
        end--;
        continue;
      }
      break;
    }

    let out = '';
    let activeStyle: RawStyle = {};
    for (let k = 0; k < end; k++) {
      const cell = line[k]!;
      if (cell.width === 0) continue;
      if (!rawStylesEqual(activeStyle, cell.style)) {
        if (!isEmptyStyle(activeStyle)) out += '\x1b[0m';
        const sgr = rawStyleToSgrCodes(cell.style);
        if (sgr) out += `\x1b[${sgr}m`;
        activeStyle = cell.style;
      }
      out += cell.char;
    }
    if (!isEmptyStyle(activeStyle)) out += '\x1b[0m';
    return out;
  });

  // Trim leading/trailing completely empty lines only at the very bottom (preserve leading blank lines if intentional? Trim trailing blank lines).
  while (serializedRows.length > 0 && serializedRows[serializedRows.length - 1] === '') {
    serializedRows.pop();
  }

  return serializedRows.join('\n');
}

/**
 * Parse resolved SGR ANSI text into styled lines and spans for SVG/PNG rendering.
 */
export function parseAnsiLines(ansi: string): StyledLine[] {
  const normalized = ansi.replace(/\r\n/g, '\n');
  const rawLines = normalized === '' ? [''] : normalized.split('\n');
  const styledLines: StyledLine[] = [];

  let currentRawStyle: RawStyle = {};

  for (const rawLine of rawLines) {
    const spans: StyledSpan[] = [];
    let buffer = '';
    let bufferCols = 0;

    const flush = (): void => {
      if (buffer.length === 0) return;
      spans.push({
        text: buffer,
        style: rawStyleToAnsiStyle(currentRawStyle),
        columns: bufferCols,
      });
      buffer = '';
      bufferCols = 0;
    };

    let i = 0;
    while (i < rawLine.length) {
      if (rawLine.charCodeAt(i) === 0x1b) {
        const next = rawLine[i + 1];
        if (next === '[') {
          let j = i + 2;
          while (j < rawLine.length) {
            const c = rawLine.charCodeAt(j);
            if (c >= 0x40 && c <= 0x7e) break;
            j++;
          }
          if (j < rawLine.length) {
            if (rawLine[j] === 'm') {
              flush();
              currentRawStyle = applySgrParamString(currentRawStyle, rawLine.slice(i + 2, j));
            }
            i = j + 1;
            continue;
          }
        } else if (next === ']') {
          let j = i + 2;
          while (j < rawLine.length) {
            if (rawLine.charCodeAt(j) === 0x07) {
              j += 1;
              break;
            }
            if (rawLine.charCodeAt(j) === 0x1b && rawLine[j + 1] === '\\') {
              j += 2;
              break;
            }
            j++;
          }
          i = j;
          continue;
        }
        i += 2;
        continue;
      }

      const cp = rawLine.codePointAt(i)!;
      const ch = String.fromCodePoint(cp);
      buffer += ch;
      bufferCols += charCellWidth(ch);
      i += ch.length;
    }

    flush();
    const columns = spans.reduce((sum, span) => sum + span.columns, 0);
    styledLines.push({ spans, columns });
  }

  return styledLines;
}
