import type { Diagnostic } from 'nostics';
import { diagnostics as d } from '../diagnostics.ts';
import { parseSource } from '../sources/parser.ts';
import type { ParsedSource } from '../types.ts';

type Entry = string | { source: string; skills?: string[]; ref?: string };
export type RemoteSkillsRequest = { parsed: ParsedSource; skills: string[] };
type ParsedField = {
  npm: Array<{ package: string; skills: string[] }>;
  remote: RemoteSkillsRequest[];
  errors: Diagnostic[];
};
const REMOTE = new Set<ParsedSource['type']>(['github', 'gitlab', 'git']);

const isEntry = (v: unknown): v is Entry => {
  if (typeof v === 'string') return true;
  if (!v || typeof v !== 'object' || !('source' in v) || typeof v.source !== 'string') return false;
  const { skills, ref } = v as { skills?: unknown; ref?: unknown };
  return (
    (skills === undefined ||
      (Array.isArray(skills) && skills.every((s) => typeof s === 'string'))) &&
    (ref === undefined || typeof ref === 'string')
  );
};
export function parseSkillsField(entries: unknown[], declarer: string): ParsedField {
  const out: ParsedField = { npm: [], remote: [], errors: [] };
  for (const raw of entries) {
    if (!isEntry(raw)) {
      out.errors.push(
        d.SKILLS_PACKAGE_SKILLS_INVALID_ENTRY({ declarer, entry: JSON.stringify(raw) })
      );
      continue;
    }
    const { source, skills = [], ref } = typeof raw === 'string' ? { source: raw } : raw;
    if (source.startsWith('npm:')) {
      ref !== undefined
        ? out.errors.push(d.SKILLS_PACKAGE_SKILLS_REF_NOT_ALLOWED({ declarer, source }))
        : out.npm.push({ package: source.slice(4), skills });
      continue;
    }
    const r = parseSource(source);
    if (!REMOTE.has(r.type))
      out.errors.push(d.SKILLS_PACKAGE_SKILLS_NOT_GIT_SOURCE({ declarer, source }));
    else if (ref !== undefined && r.ref !== undefined)
      out.errors.push(d.SKILLS_PACKAGE_SKILLS_DUPLICATE_REF({ declarer, source }));
    else
      out.remote.push({
        parsed: { ...r, ref: ref ?? r.ref },
        skills: r.skillFilter ? [...skills, r.skillFilter] : skills,
      });
  }
  return out;
}
