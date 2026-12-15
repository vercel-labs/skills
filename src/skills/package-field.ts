import type { Diagnostic } from 'nostics';
import { diagnostics } from '../diagnostics.ts';
import { parseSource } from '../sources/parser.ts';
import type { ParsedSource } from '../types.ts';

type SkillsFieldEntry = string | { source: string; skills?: string[]; ref?: string };

export interface RemoteSkillsRequest {
  parsed: ParsedSource;
  skills: string[];
}

export interface ParsedSkillsField {
  npm: Array<{ package: string; skills: string[] }>;
  remote: RemoteSkillsRequest[];
  errors: Diagnostic[];
}

const REMOTE_SOURCE_TYPES = new Set<ParsedSource['type']>(['github', 'gitlab', 'git']);

function isSkillsFieldEntry(value: unknown): value is SkillsFieldEntry {
  if (typeof value === 'string') return true;
  if (
    !value ||
    typeof value !== 'object' ||
    !('source' in value) ||
    typeof value.source !== 'string'
  ) {
    return false;
  }
  const { skills, ref } = value as { skills?: unknown; ref?: unknown };
  const hasValidSkills =
    skills === undefined ||
    (Array.isArray(skills) && skills.every((skill) => typeof skill === 'string'));
  const hasValidRef = ref === undefined || typeof ref === 'string';
  return hasValidSkills && hasValidRef;
}

export function parseSkillsField(
  entries: unknown[],
  declarer: string,
  field: 'skills' | 'devSkills' = 'skills'
): ParsedSkillsField {
  const result: ParsedSkillsField = { npm: [], remote: [], errors: [] };

  for (const rawEntry of entries) {
    if (!isSkillsFieldEntry(rawEntry)) {
      const entry = JSON.stringify(rawEntry);
      result.errors.push(
        field === 'devSkills'
          ? diagnostics.SKILLS_PACKAGE_DEV_SKILLS_INVALID_ENTRY({ entry })
          : diagnostics.SKILLS_PACKAGE_SKILLS_INVALID_ENTRY({ declarer, entry })
      );
      continue;
    }

    const {
      source,
      skills = [],
      ref,
    } = typeof rawEntry === 'string' ? { source: rawEntry } : rawEntry;

    if (source.startsWith('npm:')) {
      if (ref !== undefined) {
        result.errors.push(diagnostics.SKILLS_PACKAGE_SKILLS_REF_NOT_ALLOWED({ declarer, source }));
      } else {
        result.npm.push({ package: source.slice('npm:'.length), skills });
      }
      continue;
    }

    const parsed = parseSource(source);
    if (!REMOTE_SOURCE_TYPES.has(parsed.type)) {
      result.errors.push(diagnostics.SKILLS_PACKAGE_SKILLS_NOT_GIT_SOURCE({ declarer, source }));
    } else if (ref !== undefined && parsed.ref !== undefined) {
      result.errors.push(diagnostics.SKILLS_PACKAGE_SKILLS_DUPLICATE_REF({ declarer, source }));
    } else {
      result.remote.push({
        parsed: { ...parsed, ref: ref ?? parsed.ref },
        skills: parsed.skillFilter ? [...skills, parsed.skillFilter] : skills,
      });
    }
  }

  return result;
}
