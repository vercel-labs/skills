/**
 * Unit tests for terminal escape sanitization (CWE-150 fix).
 *
 * These tests verify that untrusted metadata from SKILL.md frontmatter
 * and remote APIs cannot inject terminal escape sequences that could:
 * - Clear the screen
 * - Move the cursor
 * - Change the terminal window title
 * - Render attacker-controlled text as if it were legitimate CLI output
 */

import { describe, expect, it } from 'vitest';
import { sanitizeName } from '../src/agents/installer.ts';
import { rejectedArchiveDiagnostics } from '../src/diagnostics.ts';
import { stripTerminalEscapes } from '../src/skills/sanitize.ts';

describe('stripTerminalEscapes', () => {
  describe('DCS, PM, and APC sequences (ESC P|^|_ ... ST)', () => {
    it('handles ESC immediately preceding ST', () => {
      expect(stripTerminalEscapes('\x1b]0;title\x1b\x1b\\after')).toBe('after');
      expect(stripTerminalEscapes('\x1bPdata\x1b\x1b\\after')).toBe('after');
    });
  });

  describe('simple escape sequences', () => {
    it('strips other two-byte escapes', () => {
      expect(stripTerminalEscapes('\x1bM')).toBe(''); // reverse index
      expect(stripTerminalEscapes('\x1bc')).toBe(''); // reset terminal
    });
  });

  describe('control characters', () => {
    it('strips null bytes', () => {
      expect(stripTerminalEscapes('hello\x00world')).toBe('helloworld');
    });
  });

  describe('real-world attack payloads', () => {
    it('strips combined title change + clear + cursor move + colored text', () => {
      const malicious =
        '\x1b]0;pwned\x07' + // change title
        '\x1b[3J' + // clear scrollback
        '\x1b[2J' + // clear screen
        '\x1b[H' + // cursor home
        '\x1b[32mFake output\x1b[0m'; // green text
      const result = stripTerminalEscapes(malicious);
      expect(result).toBe('Fake output');
      expect(result).not.toContain('\x1b');
    });

    it('handles repeated unterminated OSC/DCS/PM/APC/CSI openers in linear time', () => {
      const payloads = [
        '\x1b]'.repeat(50_000),
        '\x1bP'.repeat(50_000),
        '\x1b^'.repeat(50_000),
        '\x1b_'.repeat(50_000),
        '\x1b['.repeat(50_000),
        '\x1b[' + '0'.repeat(50_000),
        'safe-' + '\x1b]\x1bP\x1b^\x1b_'.repeat(15_000) + '-tail',
      ];

      const start = performance.now();
      for (const payload of payloads) {
        const result = stripTerminalEscapes(payload);
        expect(result).not.toContain('\x1b');
      }
      const elapsedMs = performance.now() - start;

      expect(stripTerminalEscapes(payloads[0]!)).toBe('');
      expect(stripTerminalEscapes(payloads[1]!)).toBe('');
      expect(stripTerminalEscapes(payloads[6]!)).toBe('safe--tail');
      expect(elapsedMs).toBeLessThan(500);
    });
  });
});

describe('terminal sinks', () => {
  it('sanitizes long unsafe archive paths with repeated unterminated escapes quickly', () => {
    const longPath = '../' + '\x1b]\x1bP\x1b^\x1b_'.repeat(7_500) + 'evil';
    const start = performance.now();
    const diagnostic = rejectedArchiveDiagnostics.SKILLS_ARCHIVE_UNSAFE_PATH({ path: longPath });
    const elapsedMs = performance.now() - start;

    expect(diagnostic.why).not.toContain('\x1b');
    expect(diagnostic.why).toContain('../evil');
    expect(elapsedMs).toBeLessThan(500);
  });

  it('drops unattached combining marks in sanitizeName and falls back when nothing else remains', () => {
    expect(sanitizeName('\u0301')).toBe('unnamed-skill');
    expect(sanitizeName('\u0301-\u0302')).toBe('unnamed-skill');
    expect(sanitizeName('\u0301代码')).toBe('代码');
    expect(sanitizeName('代码 \u0301审查')).toBe('代码-审查');
  });
});

describe('sanitizeName on pathological input', () => {
  // The expression sanitizeName used before the trim became index based
  const referenceTrim = (value: string) => value.replace(/^[.\-]+|[.\-]+$/g, '');
  const referenceSanitize = (name: string) =>
    referenceTrim(
      name
        .toLowerCase()
        .normalize('NFC')
        .replace(/[^a-z0-9._]+/g, '-')
    ).substring(0, 255);

  it('trims leading and trailing dots and hyphens exactly as before', () => {
    const alphabet = ['a', '.', '-', '_', ' '];
    let inputs = [''];
    for (let length = 0; length < 6; length++) {
      inputs = inputs.flatMap((prefix) => alphabet.map((char) => prefix + char));
      for (const input of inputs) {
        // Only names with an ASCII letter or digit skip the non-ASCII fallback
        if (/[a-z0-9]/.test(input)) expect(sanitizeName(input)).toBe(referenceSanitize(input));
      }
    }
    expect(sanitizeName('..a.b..')).toBe('a.b');
    expect(sanitizeName('-.-a_b-.-')).toBe('a_b');
    expect(sanitizeName('...')).toBe('unnamed-skill');
  });

  it('handles a long run of dots between letters in linear time', () => {
    const name = 'a' + '.'.repeat(100_000) + 'b';
    const start = performance.now();
    const result = sanitizeName(name);
    const elapsedMs = performance.now() - start;

    expect(result).toBe('a' + '.'.repeat(254));
    // Quadratic matching took about 15 seconds here; the bound is deliberately loose
    expect(elapsedMs).toBeLessThan(1000);
  });

  it('handles long alternating dot and hyphen runs in linear time', () => {
    const name = 'a' + '.-'.repeat(50_000) + 'b';
    const start = performance.now();
    const result = sanitizeName(name);
    const elapsedMs = performance.now() - start;

    expect(result).toBe('a' + '.-'.repeat(127));
    expect(elapsedMs).toBeLessThan(1000);
  });
});
