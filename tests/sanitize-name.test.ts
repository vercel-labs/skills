/**
 * Unit tests for sanitizeName function in skills/sanitize.ts
 *
 * These tests verify the sanitization logic for skill names to ensure:
 * - Path traversal attacks are prevented
 * - Names follow kebab-case convention
 * - Special characters are handled safely
 */

import { describe, expect, it } from 'vitest';
import { sanitizeName } from '../src/agents/installer.ts';

describe('sanitizeName', () => {
  describe('names without ASCII letters or digits', () => {
    it('drops unattached combining marks and falls back when nothing else remains', () => {
      expect(sanitizeName('\u0301')).toBe('unnamed-skill');
      expect(sanitizeName('\u0301-\u0302')).toBe('unnamed-skill');
      expect(sanitizeName('\u0301代码')).toBe('代码');
      expect(sanitizeName('代码 \u0301审查')).toBe('代码-审查');
    });
  });
});
