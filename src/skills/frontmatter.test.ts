import { describe, expect, it } from 'vitest';
import { parseFrontmatterAsync, tryFastParseSimpleYaml } from './frontmatter-fast.ts';
import { parseFrontmatter, setFrontmatterName } from './frontmatter.ts';

describe('parseFrontmatter', () => {
  it.each([
    ['single-line HTML comment', '<!-- Absorbed from upstream/repo (MIT). -->\n'],
    ['multi-line HTML comment', '<!--\n  Provenance header.\n-->\n'],
    ['stacked comments and blank lines', '<!-- A -->\n<!-- B -->\n\n'],
    ['BOM and HTML comment', '\uFEFF<!-- License -->\r\n'],
    ['leading blank lines', '\n\n\n'],
  ])('tolerates %s before frontmatter', async (_label, prefix) => {
    const raw = `${prefix}---\nname: my-skill\ndescription: A skill.\n---\n# Body\n`;
    const expected = {
      data: { name: 'my-skill', description: 'A skill.' },
      content: '# Body\n',
    };
    expect(parseFrontmatter(raw)).toEqual(expected);
    expect(await parseFrontmatterAsync(raw)).toEqual(expected);
  });

  it('tolerates trailing spaces or tabs after the opening delimiter', async () => {
    for (const raw of [
      '--- \nname: my-skill\ndescription: A skill.\n---\n# Body\n',
      '---\t\r\nname: my-skill\r\ndescription: A skill.\r\n---\r\n# Body\r\n',
    ]) {
      const expected = {
        data: { name: 'my-skill', description: 'A skill.' },
        content: raw.endsWith('\r\n') ? '# Body\r\n' : '# Body\n',
      };
      expect(parseFrontmatter(raw)).toEqual(expected);
      expect(await parseFrontmatterAsync(raw)).toEqual(expected);
    }
    for (const raw of [
      '----\nname: my-skill\n---\n',
      '---js\nname: my-skill\n---\n',
      '--- foo\nname: my-skill\n---\n',
    ]) {
      expect(parseFrontmatter(raw)).toEqual({ data: {}, content: raw });
      expect(await parseFrontmatterAsync(raw)).toEqual({ data: {}, content: raw });
    }
  });

  it('rejects indented or same-line delimiters and unclosed comments in linear time', async () => {
    for (const raw of [
      '  ---\nname: indented\n---\n',
      '<!-- comment -->---\nname: inline\n---\n',
      '<!-- unclosed\n---\nname: hidden\n---\n',
      ' '.repeat(50_000) + '<!-- unclosed',
    ]) {
      expect(parseFrontmatter(raw)).toEqual({ data: {}, content: raw });
      expect(await parseFrontmatterAsync(raw)).toEqual({ data: {}, content: raw });
    }
  });

  it('fast-paths simple flat and 1-level nested frontmatter', async () => {
    const raw = [
      '---',
      'name: my-skill',
      'description: "Use React\'s hooks safely"',
      "license: 'MIT'",
      'metadata:',
      '  author: vercel',
      '  internal: true',
      '  draft: false',
      '---',
      '# Body',
      '',
    ].join('\n');
    const expected = {
      data: {
        name: 'my-skill',
        description: "Use React's hooks safely",
        license: 'MIT',
        metadata: { author: 'vercel', internal: true, draft: false },
      },
      content: '# Body\n',
    };
    expect(tryFastParseSimpleYaml(raw.slice(4, raw.indexOf('\n---')))).toEqual(expected.data);
    expect(parseFrontmatter(raw)).toEqual(expected);
    expect(await parseFrontmatterAsync(raw)).toEqual(expected);
  });

  it.each([
    ['multiline folded scalar', 'name: example\ndescription: >\n  hello\n  world'],
    ['comments', 'name: example # inline comment\ndescription: test'],
    ['numbers and nulls', 'name: 123\nversion: 1.5\nempty: null'],
    ['escape sequences', 'name: "line1\\nline2"\ndescription: ok'],
    ['arrays', 'name: example\ntags:\n  - a\n  - b'],
    ['flow collections', 'name: example\nmetadata: { internal: true }'],
    ['empty mapping key', 'name:\ndescription: ok'],
    ['unquoted null key', 'null: foo\ndescription: ok'],
  ])('falls back to full yaml parser for %s', async (_label, yamlBody) => {
    expect(tryFastParseSimpleYaml(yamlBody)).toBeNull();
    const raw = `---\n${yamlBody}\n---\n# Body\n`;
    expect(await parseFrontmatterAsync(raw)).toEqual(parseFrontmatter(raw));
  });

  it('preserves YAML 1.2 parity for non-ASCII Unicode whitespace and keyword keys', async () => {
    const { parse: parseYaml } = await import('yaml');
    const validCases = [
      'flag: true\u00A0',
      'desc: hello\u3000',
      'val: a\uFEFF',
      'val: a\x0B',
      'null: foo',
      'Null: bar',
      'NULL: baz',
      'True: yes',
      'False: no',
      'metadata:\n  null: bar',
    ];
    for (const yamlBody of validCases) {
      const raw = `---\n${yamlBody}\n---\n# Body\n`;
      const expected = {
        data: parseYaml(yamlBody) as Record<string, unknown>,
        content: '# Body\n',
      };
      expect(parseFrontmatter(raw)).toEqual(expected);
      expect(await parseFrontmatterAsync(raw)).toEqual(expected);
    }

    for (const invalidBody of [
      'name: "hello"\u00A0',
      'key: \u00A0\n  sub: val',
      'null: foo\nNull: bar',
      'true: a\nTrue: b',
    ]) {
      const raw = `---\n${invalidBody}\n---\n# Body\n`;
      expect(() => parseFrontmatter(raw)).toThrow();
      await expect(parseFrontmatterAsync(raw)).rejects.toThrow();
    }
  });

  it.each([
    ['embedded carriage return', '\r'],
    ['Unicode line separator', '\u2028'],
    ['Unicode paragraph separator', '\u2029'],
  ])('bails out in linear time on long whitespace followed by %s', async (_label, separator) => {
    const withinLimitBody = `name:${' '.repeat(4000)}${separator}evil`;
    const overLimitBody = `name:${' '.repeat(100_000)}${separator}evil`;

    const start = performance.now();
    expect(tryFastParseSimpleYaml(withinLimitBody)).toBeNull();
    expect(tryFastParseSimpleYaml(overLimitBody)).toBeNull();
    expect(performance.now() - start).toBeLessThan(100);

    const raw = `---\n${withinLimitBody}\ndescription: ok\n---\n# Body\n`;
    const asyncStart = performance.now();
    await parseFrontmatterAsync(raw).catch(() => {});
    expect(performance.now() - asyncStart).toBeLessThan(500);
  });
});

describe('setFrontmatterName', () => {
  it('renames a skill whose closing delimiter has trailing whitespace', async () => {
    const raw = '---\r\nname: alpha\r\ndescription: d\r\n---  \t\r\n# Body\r\n';
    const renamed = setFrontmatterName(raw, 'beta');
    expect(renamed).toBe(raw.replace('alpha', 'beta'));
    const expected = { data: { name: 'beta', description: 'd' }, content: '# Body\r\n' };
    expect(parseFrontmatter(renamed)).toEqual(expected);
    expect(await parseFrontmatterAsync(renamed)).toEqual(expected);
  });

  it('renames a skill whose opening delimiter has trailing whitespace', () => {
    const raw = '--- \t\r\nname: alpha\r\ndescription: d\r\n---\r\n# Body\r\n';
    expect(setFrontmatterName(raw, 'beta')).toBe(raw.replace('alpha', 'beta'));
  });

  it('updates a quoted name key without touching comments, nested names or the body', () => {
    const raw =
      '---\r\n"name": alpha # original\r\nmetadata:\r\n  name: nested\r\n---\r\n# Body\r\n';
    const renamed = setFrontmatterName(raw, 'beta');

    expect(renamed).toBe(raw.replace('alpha', 'beta'));
    expect(parseFrontmatter(renamed).data.name).toBe('beta');
  });

  it('keeps the next key on its own line when replacing a folded name', () => {
    const raw = '---\n  name: >-\n    alpha\n  description: d\n---\n';
    const renamed = setFrontmatterName(raw, 'true');

    expect(parseFrontmatter(renamed).data).toEqual({ name: 'true', description: 'd' });
  });

  it('fills an empty name before its inline comment', () => {
    expect(setFrontmatterName('---\nname: # placeholder\n---\n', 'beta')).toBe(
      '---\nname: beta # placeholder\n---\n'
    );
  });

  it('keeps long space-separated names on a single line', () => {
    const longName = 'word '.repeat(25).trim();
    const renamed = setFrontmatterName('---\nname: alpha\ndescription: d\n---\n', longName);

    expect(parseFrontmatter(renamed).data).toEqual({ name: longName, description: 'd' });
  });

  it('adds a missing name first', () => {
    expect(setFrontmatterName('---\ndescription: d\n---\n', 'beta')).toBe(
      '---\nname: beta\ndescription: d\n---\n'
    );
  });
});
