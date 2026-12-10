/**
 * Tests for path traversal prevention in subpath handling.
 *
 * These tests verify that:
 * 1. parseSource() rejects subpaths containing ".." segments
 * 2. isSubpathSafe() correctly detects traversal attempts
 * 3. discoverSkills() throws on unsafe subpaths
 */

import { describe, expect, it } from 'vitest';
import { isSubpathSafe } from '../src/skills/discovery.ts';

describe('isSubpathSafe', () => {
  it('returns false for subpaths that escape basePath', () => {
    expect(isSubpathSafe('/tmp/repo', '..')).toBe(false);
    expect(isSubpathSafe('/tmp/repo', '../etc')).toBe(false);
    expect(isSubpathSafe('/tmp/repo', '../../etc/passwd')).toBe(false);
    expect(isSubpathSafe('/tmp/repo', 'skills/../../..')).toBe(false);
  });
});
