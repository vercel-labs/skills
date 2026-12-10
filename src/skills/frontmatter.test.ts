import { describe, it, expect } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseFrontmatter, setFrontmatterName } from './frontmatter.ts';
import { parseFrontmatterAsync, tryFastParseSimpleYaml } from './frontmatter-fast.ts';
import { parseSkillMd } from './discovery.ts';

describe('parseFrontmatter', () => {
  it.each([
    ['LF', '\n', ''],
    ['CRLF', '\r\n', ''],
    ['BOM and LF', '\n', '\uFEFF'],
    ['BOM and CRLF', '\r\n', '\uFEFF'],
  ])('reads YAML with %s', (_label, newline, prefix) => {
    const raw =
      prefix +
      ['---', 'name: example', 'description: Example skill', '---', '# Body', ''].join(newline);
    expect(parseFrontmatter(raw)).toEqual({
      data: { name: 'example', description: 'Example skill' },
      content: '# Body' + newline,
    });
  });

  it.each(['', '\uFEFF'])('keeps JavaScript frontmatter unsupported (prefix %j)', (prefix) => {
    const raw = prefix + '---js\n({ name: "example", description: "Example skill" })\n---\n# Body';
    expect(parseFrontmatter(raw)).toEqual({ data: {}, content: raw });
  });

  it('preserves text without frontmatter', () => {
    const raw = '\uFEFF# Body\n';
    expect(parseFrontmatter(raw)).toEqual({ data: {}, content: raw });
  });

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

  it('keeps original raw content when leading comments have no frontmatter', async () => {
    const raw = '<!-- Only a comment -->\n\n# Body\n';
    expect(parseFrontmatter(raw)).toEqual({ data: {}, content: raw });
    expect(await parseFrontmatterAsync(raw)).toEqual({ data: {}, content: raw });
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
  ])('falls back to full yaml parser for %s', async (_label, yamlBody) => {
    expect(tryFastParseSimpleYaml(yamlBody)).toBeNull();
    const raw = `---\n${yamlBody}\n---\n# Body\n`;
    expect(await parseFrontmatterAsync(raw)).toEqual(parseFrontmatter(raw));
  });

  it('delegates invalid YAML syntax errors to the full yaml parser', async () => {
    const raw = '---\nname: example\nnote: foo: bar\n---\n# Body\n';
    expect(tryFastParseSimpleYaml('name: example\nnote: foo: bar')).toBeNull();
    expect(() => parseFrontmatter(raw)).toThrow();
    await expect(parseFrontmatterAsync(raw)).rejects.toThrow();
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

  it('bails out to full yaml parser for excessively long frontmatter lines', () => {
    const longLine = `description: ${'a'.repeat(9000)}`;
    expect(tryFastParseSimpleYaml(longLine)).toBeNull();
    expect(parseFrontmatter(`---\nname: ok\n${longLine}\n---\n`).data).toEqual({
      name: 'ok',
      description: 'a'.repeat(9000),
    });
  });
});

describe('parseSkillMd', () => {
  it.each(['\n', '\r\n'])('loads a BOM-prefixed skill with newline %j', async (newline) => {
    const dir = await mkdtemp(join(tmpdir(), 'skills-bom-'));
    const path = join(dir, 'SKILL.md');
    const raw =
      '\uFEFF' +
      ['---', 'name: example', 'description: Example skill', '---', '# Body', ''].join(newline);
    try {
      await writeFile(path, raw, 'utf8');
      const skill = await parseSkillMd(path);
      expect(skill).toMatchObject({
        name: 'example',
        description: 'Example skill',
        path: dir,
        rawContent: raw,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('setFrontmatterName', () => {
  it('replaces the name and keeps everything else byte for byte', () => {
    const raw = '---\nname: alpha\ndescription: d\nlicense: MIT\n---\n# Body\nname: alpha\n';
    expect(setFrontmatterName(raw, 'beta')).toBe(
      '---\nname: beta\ndescription: d\nlicense: MIT\n---\n# Body\nname: alpha\n'
    );
  });

  it('keeps CRLF line endings and a BOM', () => {
    const raw = '\uFEFF---\r\nname: alpha\r\ndescription: d\r\n---\r\n# Body\r\n';
    expect(setFrontmatterName(raw, 'beta')).toBe(
      '\uFEFF---\r\nname: beta\r\ndescription: d\r\n---\r\n# Body\r\n'
    );
  });

  it('replaces a quoted or multi-line name', () => {
    expect(setFrontmatterName('---\nname: "Alpha Skill"\ndescription: d\n---\n', 'beta')).toBe(
      '---\nname: beta\ndescription: d\n---\n'
    );
    expect(
      setFrontmatterName('---\nname: >\n  Alpha\n  Skill\ndescription: d\n---\n', 'beta')
    ).toBe('---\nname: beta\ndescription: d\n---\n');
  });

  it('adds a missing name first', () => {
    expect(setFrontmatterName('---\ndescription: d\n---\n', 'beta')).toBe(
      '---\nname: beta\ndescription: d\n---\n'
    );
  });

  it('quotes names YAML would read as another type', () => {
    const renamed = setFrontmatterName('---\nname: alpha\n---\n', '123');
    expect(parseFrontmatter(renamed).data.name).toBe('123');
  });

  it('leaves content without frontmatter unchanged', () => {
    expect(setFrontmatterName('# Just markdown\n', 'beta')).toBe('# Just markdown\n');
  });

  it('preserves leading HTML comments and blank lines byte for byte', () => {
    const raw = '<!-- License (MIT) -->\n\n---\nname: alpha\ndescription: d\n---\n# Body\n';
    expect(setFrontmatterName(raw, 'beta')).toBe(
      '<!-- License (MIT) -->\n\n---\nname: beta\ndescription: d\n---\n# Body\n'
    );
  });
});
