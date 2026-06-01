import { describe, it, expect } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseFrontmatter, setFrontmatterName } from './frontmatter.ts';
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
  ])('tolerates %s before frontmatter', (_label, prefix) => {
    const raw = `${prefix}---\nname: my-skill\ndescription: A skill.\n---\n# Body\n`;
    expect(parseFrontmatter(raw)).toEqual({
      data: { name: 'my-skill', description: 'A skill.' },
      content: '# Body\n',
    });
  });

  it('keeps original raw content when leading comments have no frontmatter', () => {
    const raw = '<!-- Only a comment -->\n\n# Body\n';
    expect(parseFrontmatter(raw)).toEqual({ data: {}, content: raw });
  });

  it('rejects indented or same-line delimiters and unclosed comments in linear time', () => {
    for (const raw of [
      '  ---\nname: indented\n---\n',
      '<!-- comment -->---\nname: inline\n---\n',
      '<!-- unclosed\n---\nname: hidden\n---\n',
      ' '.repeat(50_000) + '<!-- unclosed',
    ]) {
      expect(parseFrontmatter(raw)).toEqual({ data: {}, content: raw });
    }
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
