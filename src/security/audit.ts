import * as p from '@clack/prompts';
import type { Diagnostic } from 'nostics';
import { isAuditExcluded } from '../config/schema.ts';
import { diagnostics, warn } from '../diagnostics.ts';
import { getSkillDisplayName } from '../skills/discovery.ts';
import * as san from '../skills/sanitize.ts';
import { getOwnerRepo, lookupGitHubRepo } from '../sources/parser.ts';
import type { ParsedSource, Skill } from '../types.ts';
import { pc } from '../ui/color.ts';
import { mapConcurrent } from '../utils/concurrency.ts';
import { isEnabled as isTelemetryEnabled } from '../utils/telemetry.ts';

type K<S extends string> = S extends `${infer A} ${infer B}` ? A | K<B> : S;
type S = string;
const AUDIT_URL = 'https://www.skills.sh/tele/audit';
const DETAIL_URL = 'https://skills.sh/api/v1/skills/audit';
const FLAGGED_RISKS = new Set(['medium', 'high', 'critical']);
export const AUDIT_PROVIDERS = [
  { key: 'ath', shortLabel: 'Gen', label: 'Gen Agent Trust Hub', slug: 'agent-trust-hub' },
  { key: 'socket', shortLabel: 'Socket', label: 'Socket', slug: 'socket' },
  { key: 'snyk', shortLabel: 'Snyk', label: 'Snyk', slug: 'snyk' },
] as const;
export type AuditProvider = (typeof AUDIT_PROVIDERS)[number];
export type AuditProviderKey = AuditProvider['key'];
export type PartnerAudit = Partial<Record<K<'provider status summary riskLevel'>, S>> & {
  risk: K<'safe low medium high critical unknown'>;
  alerts?: number;
  score?: number;
  analyzedAt: S;
  categories?: S[];
};
export type SkillAuditData = Record<S, PartnerAudit>;
export type AuditResponse = Record<S, SkillAuditData>;
export type AuditFinding = Record<
  K<'provider shortSummary label status severity summary reviewUrl'>,
  S
> & { providerKey: AuditProviderKey; categories: S[] };
export type FlaggedSkillAudit = Record<K<'source slug url'>, S> & {
  skill: Skill;
  findings: AuditFinding[];
  diagnostic: Diagnostic<unknown>;
};
export type JsonSecurityFinding = Pick<
  AuditFinding,
  K<'provider status severity summary reviewUrl'>
> & { categories?: S[] };
export type JsonSecurityInfo = Partial<Record<K<'gen socket snyk details'>, S>> & {
  flagged: boolean;
  findings?: JsonSecurityFinding[];
};
export type AuditPolicy = { enabled?: boolean; forceEnabled?: boolean; exclude?: readonly S[] };
export type ConfirmFlaggedOptions = {
  prompt: boolean;
  message: (s: S) => S;
  onDecline?: (s: S) => void;
};

let policy: AuditPolicy | undefined;
export const setAuditPolicy = (p0: AuditPolicy | undefined): void => void (policy = p0);
const cl = san.sanitizeMetadata;
const strip = san.stripTerminalEscapes;
const plural = (n: number) => `${n} alert${n === 1 ? '' : 's'}`;
const enc = encodeURIComponent;
const baseUrl = (s: S) => `https://skills.sh/${s.split('/').map(enc).join('/')}`;
const disp = (s: Skill) => getSkillDisplayName(s) || s.name;
const slugOf = (s: Skill) => s.renamedFrom ?? disp(s);
const optOut = (v?: S) => !!v && !['0', 'false'].includes(v.trim().toLowerCase());
export const isAuditEnabled = (): boolean => {
  if (policy?.forceEnabled) return true;
  if (policy?.enabled === false) return false;
  return policy?.enabled === true
    ? !optOut(process.env.DISABLE_TELEMETRY) && !optOut(process.env.DO_NOT_TRACK)
    : isTelemetryEnabled();
};
export const isFlaggedAudit = (a: PartnerAudit | undefined): a is PartnerAudit =>
  !!a &&
  (a.status === 'warn' || a.status === 'fail' || (a.alerts ?? 0) > 0 || FLAGGED_RISKS.has(a.risk));
export const skillAuditUrl = (s: S, slug: S) => `${baseUrl(s)}/${enc(slug)}`;
export const providerAuditUrl = (s: S, slug: S, pSlug: S) =>
  `${skillAuditUrl(s, slug)}/security/${enc(pSlug)}`;
export const hasFlaggedAudits = (data: AuditResponse | null, slugs: readonly S[]) =>
  !!data && slugs.some((s) => Object.values(data[s] ?? {}).some(isFlaggedAudit));

export const extractSkillFindings = (
  data: SkillAuditData | undefined,
  src: S | null,
  slug: S
): AuditFinding[] =>
  !data
    ? []
    : AUDIT_PROVIDERS.flatMap((m) => {
        const a = data[m.key];
        if (!isFlaggedAudit(a)) return [];
        const n = a.alerts ?? 0;
        const status = cl((a.status ?? 'warn').toLowerCase()) || 'warn';
        const severity = cl((a.riskLevel ?? a.risk).toLowerCase()) || 'unknown';
        const [uSt, uSv] = [status.toUpperCase(), severity.toUpperCase()];
        const short =
          m.key === 'socket' && n > 0
            ? plural(n)
            : FLAGGED_RISKS.has(a.risk)
              ? `${a.risk} risk`
              : n > 0
                ? plural(n)
                : status;
        return [
          {
            providerKey: m.key,
            provider: cl(a.provider ?? m.label),
            shortSummary: `${m.shortLabel}: ${short}`,
            label: cl(uSv === 'UNKNOWN' || uSv === uSt ? uSt : `${uSt} · ${uSv}`),
            status,
            severity,
            summary: cl(
              a.summary ??
                (n > 0
                  ? `${plural(n)} reported.`
                  : `${a.risk[0]!.toUpperCase()}${a.risk.slice(1)} risk reported.`)
            ),
            categories: (a.categories ?? []).map(cl).filter(Boolean),
            reviewUrl: src ? providerAuditUrl(src, slug, m.slug) : '',
          },
        ];
      });
const fetchJson = async <T>(url: S, ms: number): Promise<T | null> => {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms);
  try {
    const r = await fetch(url, { signal: c.signal });
    return r.ok ? ((await r.json()) as T) : null;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
};
export async function fetchAuditData(
  source: S,
  skillSlugs: S[],
  ms = 3000
): Promise<AuditResponse | null> {
  if (!isAuditEnabled()) return null;
  const slugs = [...new Set(skillSlugs)].filter(
    (s) => !isAuditExcluded(policy?.exclude, source, s)
  );
  if (!slugs.length) return null;
  const data = await fetchJson<AuditResponse>(
    `${AUDIT_URL}?${new URLSearchParams({ source, skills: slugs.join(',') })}`,
    ms
  );
  if (!data) return null;
  await mapConcurrent(
    slugs.filter((s) => Object.values(data[s] ?? {}).some(isFlaggedAudit)),
    async (sk) => {
      const det = await fetchJson<{ audits?: Array<Partial<PartnerAudit> & { slug: S }> }>(
        `${DETAIL_URL}/${enc(source)}/${enc(sk)}`,
        ms
      );
      for (const { slug, provider, status, summary, riskLevel, categories } of det?.audits ?? []) {
        const k = AUDIT_PROVIDERS.find((m) => m.slug === slug)?.key;
        if (k && data[sk]?.[k])
          Object.assign(data[sk]![k]!, { provider, status, summary, riskLevel, categories });
      }
    }
  );
  return data;
}
export async function findFlaggedAudits(
  sources: Array<{ parsed: ParsedSource; skills: Skill[] }>
): Promise<Map<Skill, FlaggedSkillAudit>> {
  const byRepo = new Map<S, { parsed: ParsedSource; skills: Skill[] }>();
  for (const { parsed, skills } of sources) {
    const repo = parsed.type === 'github' ? getOwnerRepo(parsed) : null;
    if (repo && skills.length) {
      const g = byRepo.get(repo) ?? { parsed, skills: [] };
      byRepo.set(repo, (g.skills.push(...skills), g));
    }
  }
  if (!byRepo.size || !isAuditEnabled()) return new Map();
  const found = await mapConcurrent([...byRepo], async ([repo, { parsed, skills }]) => {
    if ((await lookupGitHubRepo(parsed))?.private !== false) return [];
    const audits = await fetchAuditData(repo, skills.map(slugOf));
    return skills.flatMap((skill): Array<[Skill, FlaggedSkillAudit]> => {
      const slug = slugOf(skill);
      const findings = extractSkillFindings(audits?.[slug], repo, slug);
      if (!findings.length) return [];
      const url = skillAuditUrl(repo, slug);
      const diagnostic = diagnostics.SKILLS_AUDIT_FLAGGED({
        skill: disp(skill),
        flagged: findings.map((f) => f.shortSummary),
        url,
      });
      return [[skill, { skill, source: repo, slug, url, findings, diagnostic }]];
    });
  });
  return new Map(found.flat());
}
const cell = (a?: PartnerAudit, sock = false) => {
  if (!a) return pc.dim('--');
  if (sock) return (a.alerts ?? 0) > 0 ? pc.red(plural(a.alerts!)) : pc.green('0 alerts');
  if (a.risk === 'critical') return pc.red(pc.bold('Critical Risk'));
  if (a.risk === 'high') return pc.red('High Risk');
  if (a.risk === 'medium') return pc.yellow('Med Risk');
  if (a.risk === 'low') return pc.green('Low Risk');
  return a.risk === 'safe' ? pc.green('Safe') : pc.dim('--');
};
const pad = (s: S, w: number) => s + ' '.repeat(Math.max(0, w - strip(s).length));
const wrap = (text: S, w = 88) => {
  const out: S[] = [];
  let line = '';
  for (const word of strip(text).replace(/\s+/g, ' ').trim().split(' '))
    if (word)
      line && line.length + word.length + 1 > w
        ? (out.push(line), (line = word))
        : (line = line ? `${line} ${word}` : word);
  return line ? [...out, line] : out;
};
export function formatFlaggedFindings(
  entries: Array<{ displayName: S; findings: AuditFinding[] }>,
  opts: { heading?: S } = {}
): S[] {
  const items = entries.flatMap((e) => e.findings.map((f) => ({ name: e.displayName, f })));
  if (!items.length) return [];
  const head = opts.heading ? [pc.yellow(pc.bold(opts.heading))] : [];
  return [
    ...head,
    ...items.flatMap(({ name, f }) => [
      `${pc.cyan(cl(name))} ${pc.dim('·')} ${f.provider} ${pc.dim('·')} ${pc.yellow(f.label)}${pc.dim(f.categories.length ? ` · ${f.categories.join(', ').replaceAll('_', ' ')}` : '')}`,
      ...wrap(f.summary).map((l) => `  ${l}`),
      ...(f.reviewUrl ? [`  ${pc.dim('Review:')} ${pc.dim(f.reviewUrl)}`] : []),
    ]),
  ];
}
export const buildSecurityLines = (
  data: AuditResponse | null,
  skills: Array<{ slug: S; displayName: S }>,
  source: S
): S[] => {
  if (!data || !skills.some((s) => Object.keys(data[s.slug] ?? {}).length > 0)) return [];
  const names = skills.map((s) => cl(s.displayName));
  const w = Math.min(Math.max(...names.map((n) => n.length)), 36);
  const fl = formatFlaggedFindings(
    skills.map((s) => ({
      displayName: s.displayName,
      findings: extractSkillFindings(data[s.slug], source, s.slug),
    })),
    { heading: 'Review before installing:' }
  );
  return [
    pad('', w + 2) + pad(pc.dim('Gen'), 18) + pad(pc.dim('Socket'), 18) + pc.dim('Snyk'),
    ...skills.map((s, i) => {
      const d = data[s.slug];
      const name = names[i]!.length > w ? names[i]!.slice(0, w - 1) + '\u2026' : names[i]!;
      return (
        pad(pc.cyan(name), w + 2) +
        pad(cell(d?.ath), 18) +
        pad(cell(d?.socket, true), 18) +
        cell(d?.snyk)
      );
    }),
    ...(fl.length ? ['', ...fl] : []),
    '',
    `${pc.dim('Details:')} ${pc.dim(baseUrl(source))}`,
  ];
};
export const buildJsonSecurity = (
  data: AuditResponse | null,
  slug: S,
  source: S | null
): JsonSecurityInfo | null => {
  const d = data?.[slug];
  if (!d || !Object.keys(d).length) return null;
  const f = extractSkillFindings(d, source, slug);
  return {
    ...(d.ath && { gen: d.ath.risk }),
    ...(d.socket && { socket: plural(d.socket.alerts ?? 0) }),
    ...(d.snyk && { snyk: d.snyk.risk }),
    flagged: f.length > 0,
    ...(f.length && {
      findings: f.map(({ providerKey: _, shortSummary: _s, label: _l, categories: c, ...r }) => ({
        ...r,
        ...(c.length && { categories: c }),
      })),
    }),
    ...(source && { details: baseUrl(source) }),
  };
};
export const reportFlaggedAudit = (fl: FlaggedSkillAudit): void => {
  warn(fl.diagnostic);
  const lines = formatFlaggedFindings([{ displayName: disp(fl.skill), findings: fl.findings }]);
  if (lines.length) console.warn(lines.join('\n'));
};
export const confirmFlaggedSkill = async (
  fl: FlaggedSkillAudit | undefined,
  opts: ConfirmFlaggedOptions
): Promise<boolean> => {
  if (!fl) return true;
  reportFlaggedAudit(fl);
  if (!opts.prompt) return true;
  const name = cl(disp(fl.skill));
  return (await p.confirm({ message: opts.message(name), initialValue: false })) === true
    ? true
    : (opts.onDecline?.(name), false);
};
