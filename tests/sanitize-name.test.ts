/**
 * Unit tests for sanitizeName function in skills/sanitize.ts
 *
 * These tests verify the sanitization logic for skill names to ensure:
 * - Path traversal attacks are prevented
 * - Names follow kebab-case convention
 * - Special characters are handled safely
 */

import { describe, it, expect } from 'vitest';
import { sanitizeName } from '../src/agents/installer.ts';

describe('sanitizeName', () => {
  describe('basic transformations', () => {
    it('converts to lowercase', () => {
      expect(sanitizeName('MySkill')).toBe('myskill');
      expect(sanitizeName('UPPERCASE')).toBe('uppercase');
    });

    it('replaces spaces with hyphens', () => {
      expect(sanitizeName('my skill')).toBe('my-skill');
      expect(sanitizeName('Convex Best Practices')).toBe('convex-best-practices');
    });

    it('replaces multiple spaces with single hyphen', () => {
      expect(sanitizeName('my   skill')).toBe('my-skill');
    });

    it('preserves dots and underscores', () => {
      expect(sanitizeName('bun.sh')).toBe('bun.sh');
      expect(sanitizeName('my_skill')).toBe('my_skill');
      expect(sanitizeName('skill.v2_beta')).toBe('skill.v2_beta');
    });

    it('preserves numbers', () => {
      expect(sanitizeName('skill123')).toBe('skill123');
      expect(sanitizeName('v2.0')).toBe('v2.0');
    });
  });

  describe('special character handling', () => {
    it('replaces special characters with hyphens', () => {
      expect(sanitizeName('skill@name')).toBe('skill-name');
      expect(sanitizeName('skill#name')).toBe('skill-name');
      expect(sanitizeName('skill$name')).toBe('skill-name');
      expect(sanitizeName('skill!name')).toBe('skill-name');
    });

    it('collapses multiple special chars into single hyphen', () => {
      expect(sanitizeName('skill@#$name')).toBe('skill-name');
      expect(sanitizeName('a!!!b')).toBe('a-b');
    });
  });

  describe('path traversal prevention', () => {
    it('prevents path traversal with ../', () => {
      expect(sanitizeName('../etc/passwd')).toBe('etc-passwd');
      expect(sanitizeName('../../secret')).toBe('secret');
    });

    it('prevents path traversal with backslashes', () => {
      expect(sanitizeName('..\\..\\secret')).toBe('secret');
    });

    it('handles absolute paths', () => {
      expect(sanitizeName('/etc/passwd')).toBe('etc-passwd');
      expect(sanitizeName('C:\\Windows\\System32')).toBe('c-windows-system32');
    });
  });

  describe('leading/trailing cleanup', () => {
    it('removes leading dots', () => {
      expect(sanitizeName('.hidden')).toBe('hidden');
      expect(sanitizeName('..hidden')).toBe('hidden');
      expect(sanitizeName('...skill')).toBe('skill');
    });

    it('removes trailing dots', () => {
      expect(sanitizeName('skill.')).toBe('skill');
      expect(sanitizeName('skill..')).toBe('skill');
    });

    it('removes leading hyphens', () => {
      expect(sanitizeName('-skill')).toBe('skill');
      expect(sanitizeName('--skill')).toBe('skill');
    });

    it('removes trailing hyphens', () => {
      expect(sanitizeName('skill-')).toBe('skill');
      expect(sanitizeName('skill--')).toBe('skill');
    });

    it('removes mixed leading dots and hyphens', () => {
      expect(sanitizeName('.-.-skill')).toBe('skill');
      expect(sanitizeName('-.-.skill')).toBe('skill');
    });
  });

  describe('edge cases', () => {
    it('returns unnamed-skill for empty string', () => {
      expect(sanitizeName('')).toBe('unnamed-skill');
    });

    it('returns unnamed-skill when only special chars', () => {
      expect(sanitizeName('...')).toBe('unnamed-skill');
      expect(sanitizeName('---')).toBe('unnamed-skill');
      expect(sanitizeName('@#$%')).toBe('unnamed-skill');
    });

    it('handles very long names (truncates to 255 chars)', () => {
      const longName = 'a'.repeat(300);
      const result = sanitizeName(longName);
      expect(result.length).toBe(255);
      expect(result).toBe('a'.repeat(255));
    });

    it('handles unicode characters', () => {
      expect(sanitizeName('skill日本語')).toBe('skill');
      expect(sanitizeName('émoji🎉skill')).toBe('moji-skill');
    });
  });

  describe('names without ASCII letters or digits', () => {
    it('keeps the letters, so different names get different folders', () => {
      expect(sanitizeName('代码审查')).toBe('代码审查');
      expect(sanitizeName('数据分析')).toBe('数据分析');
      expect(sanitizeName('مراجعة الكود')).toBe('مراجعة-الكود');
      expect(sanitizeName('Проверка Кода')).toBe('проверка-кода');
      expect(sanitizeName('कोड समीक्षा')).toBe('कोड-समीक्षा');
    });

    it('replaces separators and strips them from the ends', () => {
      expect(sanitizeName('代码_审查')).toBe('代码-审查');
      expect(sanitizeName('../代码/审查')).toBe('代码-审查');
      expect(sanitizeName('..\\代码\u0000审查..')).toBe('代码-审查');
      expect(sanitizeName('\u202e代码\u200b')).toBe('代码');
    });

    it('maps composed and decomposed forms to the same folder', () => {
      expect(sanitizeName('й'.normalize('NFD'))).toBe(sanitizeName('й'.normalize('NFC')));
      expect(sanitizeName('Й'.normalize('NFD'))).toBe(sanitizeName('Й'.normalize('NFC')));
      expect(sanitizeName('äöü'.normalize('NFD'))).toBe('äöü');
      expect(sanitizeName('é'.normalize('NFD'))).toBe('é');
    });

    it('drops unattached combining marks and falls back when nothing else remains', () => {
      expect(sanitizeName('\u0301')).toBe('unnamed-skill');
      expect(sanitizeName('\u0301-\u0302')).toBe('unnamed-skill');
      expect(sanitizeName('\u0301代码')).toBe('代码');
      expect(sanitizeName('代码 \u0301审查')).toBe('代码-审查');
    });

    it('limits the name to 255 bytes without splitting a character or grapheme cluster', () => {
      const result = sanitizeName('码'.repeat(300));
      expect(result).toBe('码'.repeat(85));
      expect(Buffer.byteLength(result)).toBe(255);

      const conjunct = sanitizeName('क'.repeat(83) + 'क्ष');
      expect(conjunct).toBe('क'.repeat(83));
      expect(Buffer.byteLength(conjunct)).toBe(249);
    });

    it('returns the same name when it is sanitized again', () => {
      for (const name of ['代码 审查', 'Проверка Кода', '码'.repeat(300)]) {
        expect(sanitizeName(sanitizeName(name))).toBe(sanitizeName(name));
      }
    });
  });

  describe('real-world examples', () => {
    it('handles GitHub repo style names', () => {
      expect(sanitizeName('vercel/next.js')).toBe('vercel-next.js');
      expect(sanitizeName('owner/repo-name')).toBe('owner-repo-name');
    });

    it('handles URLs', () => {
      expect(sanitizeName('https://example.com')).toBe('https-example.com');
    });

    it('handles mintlify style names', () => {
      expect(sanitizeName('docs.example.com')).toBe('docs.example.com');
      expect(sanitizeName('bun.sh')).toBe('bun.sh');
    });
  });
});
