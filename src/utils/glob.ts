import { posix } from 'path';

interface Extglob {
  op: '@' | '?' | '+' | '*' | '!';
  alts: string[];
  end: number;
}

interface NumericBraceRange {
  kind: 'numeric';
  start: bigint;
  step: bigint;
  min: bigint;
  max: bigint;
  padWidth: number;
  maxLen: number;
  endIndex: number;
}

interface AlphaBraceRange {
  kind: 'alpha';
  start: number;
  step: number;
  min: number;
  max: number;
  endIndex: number;
}

type BraceRange = NumericBraceRange | AlphaBraceRange;

const NUMERIC_RANGE_RE = /^(-?\d+)\.\.(-?\d+)(?:\.\.(-?\d+))?$/;
const ALPHA_RANGE_RE = /^([a-zA-Z])\.\.([a-zA-Z])(?:\.\.(-?\d+))?$/;
const PADDED_NUMBER_RE = /^-?0\d/;

function parseBraceRange(body: string, endIndex: number): BraceRange | null {
  const num = NUMERIC_RANGE_RE.exec(body);
  if (num) {
    const startRaw = num[1]!;
    const endRaw = num[2]!;
    const start = BigInt(startRaw);
    const end = BigInt(endRaw);
    const rawStep = num[3] !== undefined ? BigInt(num[3]) : 1n;
    const step = rawStep === 0n ? 1n : rawStep < 0n ? -rawStep : rawStep;
    const min = start <= end ? start : end;
    const max = start <= end ? end : start;
    const padWidth =
      PADDED_NUMBER_RE.test(startRaw) || PADDED_NUMBER_RE.test(endRaw)
        ? Math.max(startRaw.length, endRaw.length)
        : 0;
    const maxLen = padWidth || Math.max(start.toString().length, end.toString().length);
    return { kind: 'numeric', start, step, min, max, padWidth, maxLen, endIndex };
  }

  const alpha = ALPHA_RANGE_RE.exec(body);
  if (alpha) {
    const start = alpha[1]!.charCodeAt(0);
    const end = alpha[2]!.charCodeAt(0);
    // Max ASCII distance between 'A' (65) and 'z' (122) is 57; any step >= 128 only matches `start`.
    const step = Math.min(128, Math.abs(Number(alpha[3] ?? 1)) || 1);
    const min = start <= end ? start : end;
    const max = start <= end ? end : start;
    return { kind: 'alpha', start, step, min, max, endIndex };
  }

  return null;
}

function findCharClassEnd(pattern: string, start: number): number {
  let i = start + 1;
  if (pattern[i] === '!' || pattern[i] === '^') i++;
  if (pattern[i] === ']') i++;
  return pattern.indexOf(']', i);
}

function matchCharClass(pattern: string, start: number, end: number, ch: string): boolean {
  if (ch === '/') return false;
  let i = start + 1;
  const negate = pattern[i] === '!' || pattern[i] === '^';
  if (negate) i++;
  let matched = false;
  while (i < end) {
    if (i + 2 < end && pattern[i + 1] === '-') {
      if (ch >= pattern[i]! && ch <= pattern[i + 2]!) matched = true;
      i += 3;
    } else {
      if (ch === pattern[i]) matched = true;
      i++;
    }
  }
  return negate ? !matched : matched;
}

function parseExtglob(pattern: string, start: number): Extglob | null {
  const op = pattern[start];
  if (
    (op !== '@' && op !== '?' && op !== '+' && op !== '*' && op !== '!') ||
    pattern[start + 1] !== '('
  ) {
    return null;
  }

  const alts: string[] = [];
  let depth = 1;
  let altStart = start + 2;

  for (let i = start + 2; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '[') {
      const end = findCharClassEnd(pattern, i);
      if (end !== -1) i = end;
    } else if (c === '(') {
      depth++;
    } else if (c === ')') {
      depth--;
      if (depth === 0) {
        alts.push(pattern.slice(altStart, i));
        return { op, alts, end: i + 1 };
      }
    } else if (c === '|' && depth === 1) {
      alts.push(pattern.slice(altStart, i));
      altStart = i + 1;
    }
  }

  return null;
}

function parseStructure(pattern: string) {
  const alts = new Map<number, number[]>();
  const exits = new Map<number, number>();
  const extglobs = new Map<number, Extglob>();
  const ranges = new Map<number, BraceRange>();
  const stack: {
    open: number;
    starts: number[];
    commas: number[];
    hasInnerComma: boolean;
    rangeKeys: number[];
  }[] = [];

  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '[') {
      const end = findCharClassEnd(pattern, i);
      if (end !== -1) i = end;
      continue;
    }
    const ext = parseExtglob(pattern, i);
    if (ext) {
      extglobs.set(i, ext);
      i = ext.end - 1;
      continue;
    }
    if (c === '{') {
      stack.push({ open: i, starts: [i + 1], commas: [], hasInnerComma: false, rangeKeys: [] });
    } else if (c === ',' && stack.length > 0) {
      const top = stack[stack.length - 1]!;
      top.commas.push(i);
      top.starts.push(i + 1);
    } else if (c === '}' && stack.length > 0) {
      const top = stack.pop()!;
      const parent = stack[stack.length - 1];
      if (top.commas.length > 0) {
        alts.set(top.open, top.starts);
        for (const comma of top.commas) exits.set(comma, i + 1);
        exits.set(i, i + 1);
        if (parent) parent.hasInnerComma = true;
      } else if (top.hasInnerComma) {
        if (parent) parent.hasInnerComma = true;
      } else {
        const range = parseBraceRange(pattern.slice(top.open + 1, i), i + 1);
        if (range) {
          ranges.set(top.open, range);
          parent?.rangeKeys.push(top.open);
        } else {
          // A `{...}` with no commas anywhere inside and not itself a valid range
          // stays literal (matching brace-expansion), so drop any inner ranges.
          for (const key of top.rangeKeys) ranges.delete(key);
        }
      }
    }
  }

  return { alts, exits, extglobs, ranges };
}

function matchGlobInternal(path: string, pattern: string, subMemo: Map<string, boolean>): boolean {
  const { alts, exits, extglobs, ranges } = parseStructure(pattern);
  const pLen = pattern.length;
  const sLen = path.length;
  const stride = sLen + 1;
  // 0 = unseen, 1 = false, 2 = true
  const memo = new Uint8Array((pLen + 1) * stride);

  const skipExits = (i: number): number => {
    while (exits.has(i)) i = exits.get(i)!;
    return i;
  };

  const matchesAnyAlt = (ext: Extglob, start: number, end: number): boolean => {
    const sub = path.slice(start, end);
    return ext.alts.some((alt) => {
      const key = `${alt}\0${sub}`;
      let matched = subMemo.get(key);
      if (matched === undefined) {
        matched = matchGlobInternal(sub, alt, subMemo);
        subMemo.set(key, matched);
      }
      return matched;
    });
  };

  const match = (pi: number, si: number): boolean => {
    const key = pi * stride + si;
    if (memo[key]) return memo[key] === 2;

    const p = skipExits(pi);
    let res = false;

    if (p === pLen) {
      res = si === sLen;
    } else if (alts.has(p)) {
      res = alts.get(p)!.some((start) => match(start, si));
    } else if (ranges.has(p)) {
      const range = ranges.get(p)!;
      if (si < sLen) {
        if (range.kind === 'alpha') {
          const code = path.charCodeAt(si);
          res =
            code >= range.min &&
            code <= range.max &&
            (code - range.start) % range.step === 0 &&
            match(range.endIndex, si + 1);
        } else {
          const hasMinus = path[si] === '-';
          if (!hasMinus || range.min < 0n) {
            const digitStart = hasMinus ? si + 1 : si;
            const limit = Math.min(sLen, si + range.maxLen);
            let digitEnd = digitStart;
            while (digitEnd < limit) {
              const code = path.charCodeAt(digitEnd);
              if (code < 48 || code > 57) break;
              digitEnd++;
            }
            if (digitEnd > digitStart) {
              const minEnd = range.padWidth > 0 ? si + range.padWidth : digitStart + 1;
              let maxEnd = digitEnd;
              if (range.padWidth > 0) maxEnd = digitEnd === minEnd ? minEnd : 0;
              else if (path[digitStart] === '0') maxEnd = minEnd;
              for (let ej = minEnd; !res && ej <= maxEnd; ej++) {
                const value = BigInt(path.slice(si, ej));
                if (
                  (!hasMinus || value < 0n) &&
                  value >= range.min &&
                  value <= range.max &&
                  (value - range.start) % range.step === 0n &&
                  match(range.endIndex, ej)
                ) {
                  res = true;
                }
              }
            }
          }
        }
      }
    } else if (extglobs.has(p)) {
      const ext = extglobs.get(p)!;
      const slash = path.indexOf('/', si);
      const segEnd = slash === -1 ? sLen : slash;

      if (ext.op === '@' || ext.op === '?') {
        res = ext.op === '?' && match(ext.end, si);
        for (let ej = si; !res && ej <= segEnd; ej++) {
          if (matchesAnyAlt(ext, si, ej) && match(ext.end, ej)) res = true;
        }
      } else if (ext.op === '*') {
        res = match(ext.end, si);
        for (let ej = si + 1; !res && ej <= segEnd; ej++) {
          if (matchesAnyAlt(ext, si, ej) && match(p, ej)) res = true;
        }
      } else if (ext.op === '+') {
        for (let ej = si; !res && ej <= segEnd; ej++) {
          if (matchesAnyAlt(ext, si, ej) && (match(ext.end, ej) || (ej > si && match(p, ej)))) {
            res = true;
          }
        }
      } else {
        // `!(a|b)` matches any single-segment slice that none of the alternatives match.
        for (let ej = si; !res && ej <= segEnd; ej++) {
          if (!matchesAnyAlt(ext, si, ej) && match(ext.end, ej)) res = true;
        }
      }
    } else {
      const c = pattern[p]!;
      if (c === '*') {
        let starEnd = p + 1;
        while (pattern[starEnd] === '*') starEnd++;
        const next = skipExits(starEnd);
        const isGlobstar =
          starEnd - p === 2 &&
          (si === 0 || path[si - 1] === '/') &&
          (next === pLen || pattern[next] === '/');

        if (isGlobstar) {
          if (next === pLen) {
            res = true;
          } else {
            // `**/` matches zero segments or one segment up through `/` and repeats.
            res = match(next + 1, si);
            if (!res && si < sLen) {
              const slash = path.indexOf('/', si);
              if (slash !== -1) res = match(p, slash + 1);
            }
          }
        } else {
          res = match(starEnd, si) || (si < sLen && path[si] !== '/' && match(p, si + 1));
        }
      } else if (c === '?') {
        res = si < sLen && path[si] !== '/' && match(p + 1, si + 1);
      } else {
        const end = c === '[' ? findCharClassEnd(pattern, p) : -1;
        if (end !== -1) {
          res = si < sLen && matchCharClass(pattern, p, end, path[si]!) && match(end + 1, si + 1);
        } else {
          res = si < sLen && path[si] === c && match(p + 1, si + 1);
        }
      }
    }

    memo[key] = res ? 2 : 1;
    return res;
  };

  return match(0, 0);
}

/**
 * Memoized glob matcher supporting `*`, `**`, `?`, `[...]` (with `!` or `^`
 * negation and ranges), `{a,b}` alternation, `{start..end[..step]}` numeric
 * and alphabetic brace sequences, and extglobs (`!(...)`, `@(...)`, `?(...)`,
 * `+(...)`, `*(...)`). Runs in polynomial time with no RegExp backtracking or
 * range expansion.
 */
export function fallbackMatchesGlob(path: string, pattern: string): boolean {
  return matchGlobInternal(path, pattern, new Map());
}

/** `path.posix.matchesGlob` landed in Node 22.5; the CLI supports Node 22.2. */
export function matchesGlob(path: string, pattern: string): boolean {
  const native = (posix as { matchesGlob?: typeof fallbackMatchesGlob }).matchesGlob;
  return typeof native === 'function' ? native(path, pattern) : fallbackMatchesGlob(path, pattern);
}
