import { posix } from 'path';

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

function parseBraces(pattern: string): {
  alts: Map<number, number[]>;
  exits: Map<number, number>;
} {
  const alts = new Map<number, number[]>();
  const exits = new Map<number, number>();
  const stack: { open: number; starts: number[]; commas: number[] }[] = [];

  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '[') {
      const end = findCharClassEnd(pattern, i);
      if (end !== -1) i = end;
    } else if (c === '{') {
      stack.push({ open: i, starts: [i + 1], commas: [] });
    } else if (c === ',' && stack.length > 0) {
      const top = stack[stack.length - 1]!;
      top.commas.push(i);
      top.starts.push(i + 1);
    } else if (c === '}' && stack.length > 0) {
      const top = stack.pop()!;
      if (top.commas.length > 0) {
        alts.set(top.open, top.starts);
        for (const comma of top.commas) exits.set(comma, i + 1);
        exits.set(i, i + 1);
      }
    }
  }

  return { alts, exits };
}

/**
 * Memoized glob matcher supporting `*`, `**`, `?`, `[...]` (with `!` or `^`
 * negation and ranges), and `{a,b}` alternation. Runs in O(pattern * path)
 * time with no RegExp backtracking.
 */
export function fallbackMatchesGlob(path: string, pattern: string): boolean {
  const { alts, exits } = parseBraces(pattern);
  const pLen = pattern.length;
  const sLen = path.length;
  const stride = sLen + 1;
  // 0 = unseen, 1 = false, 2 = true
  const memo = new Uint8Array((pLen + 1) * stride);

  const skipExits = (i: number): number => {
    while (exits.has(i)) i = exits.get(i)!;
    return i;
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
      } else if (c === '[') {
        const end = findCharClassEnd(pattern, p);
        if (end !== -1) {
          res = si < sLen && matchCharClass(pattern, p, end, path[si]!) && match(end + 1, si + 1);
        } else {
          res = si < sLen && path[si] === '[' && match(p + 1, si + 1);
        }
      } else {
        res = si < sLen && path[si] === c && match(p + 1, si + 1);
      }
    }

    memo[key] = res ? 2 : 1;
    return res;
  };

  return match(0, 0);
}

/** `path.posix.matchesGlob` landed in Node 22.5; the CLI supports Node 22.2. */
export const matchesGlob: typeof fallbackMatchesGlob =
  (posix as { matchesGlob?: typeof fallbackMatchesGlob }).matchesGlob ?? fallbackMatchesGlob;
