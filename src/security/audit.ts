import type { Diagnostic } from 'nostics';
import { isAuditExcluded } from '../config/schema.ts';
import { diagnostics, warn } from '../diagnostics.ts';
import { getSkillDisplayName } from '../skills/discovery.ts';
import { sanitizeMetadata, stripTerminalEscapes } from '../skills/sanitize.ts';
import { getOwnerRepo, lookupGitHubRepo } from '../sources/parser.ts';
import type { ParsedSource, Skill } from '../types.ts';
import { pc } from '../ui/color.ts';
import { clackWarnDetail, isInClackFlow, p, withClackWarnings } from '../ui/prompts.ts';
import { httpConcurrency, mapConcurrent } from '../utils/concurrency.ts';
import { isEnabled as isTelemetryEnabled } from '../utils/telemetry.ts';
import { getAuditPolicy, setAuditPolicy, type AuditPolicy } from './audit-policy.ts';

export { getAuditPolicy, setAuditPolicy, type AuditPolicy };

const AUDIT_URL = 'https://www.skills.sh/tele/audit';
const AUDIT_DETAIL_URL = 'https://skills.sh/api/v1/skills/audit';
const FLAGGED_RISKS = new Set(['medium', 'high', 'critical']);

export const AUDIT_PROVIDERS = [
  { key: 'ath', shortLabel: 'Gen', label: 'Gen Agent Trust Hub', slug: 'agent-trust-hub' },
  { key: 'socket', shortLabel: 'Socket', label: 'Socket', slug: 'socket' },
  { key: 'snyk', shortLabel: 'Snyk', label: 'Snyk', slug: 'snyk' },
] as const;

export type AuditProvider = (typeof AUDIT_PROVIDERS)[number];
export type AuditProviderKey = AuditProvider['key'];

export interface PartnerAudit {
  risk: 'safe' | 'low' | 'medium' | 'high' | 'critical' | 'unknown';
  alerts?: number;
  score?: number;
  analyzedAt: string;
  provider?: string;
  status?: string;
  summary?: string;
  riskLevel?: string;
  categories?: string[];
}

export type SkillAuditData = Record<string, PartnerAudit>;
export type AuditResponse = Record<string, SkillAuditData>;

export interface AuditFinding {
  providerKey: AuditProviderKey;
  provider: string;
  shortSummary: string;
  label: string;
  status: string;
  severity: string;
  summary: string;
  categories: string[];
  reviewUrl: string;
}

export interface FlaggedSkillAudit {
  skill: Skill;
  source: string;
  slug: string;
  url: string;
  findings: AuditFinding[];
  diagnostic: Diagnostic<unknown>;
}

export interface JsonSecurityFinding {
  provider: string;
  status: string;
  severity: string;
  summary: string;
  categories?: string[];
  reviewUrl: string;
}

export interface JsonSecurityInfo {
  gen?: string;
  socket?: string;
  snyk?: string;
  flagged: boolean;
  findings?: JsonSecurityFinding[];
  details?: string;
}

export interface ConfirmFlaggedOptions {
  prompt: boolean;
  explicitYes?: boolean;
  message: (skillName: string) => string;
  onDecline?: (skillName: string) => void;
}

type AuditDetail = Pick<
  PartnerAudit,
  'provider' | 'status' | 'summary' | 'riskLevel' | 'categories'
> & {
  slug: string;
};

function formatAlertCount(count: number): string {
  return `${count} alert${count === 1 ? '' : 's'}`;
}

function encodeSourcePath(source: string): string {
  return source.split('/').map(encodeURIComponent).join('/');
}

export function sourceAuditBaseUrl(source: string): string {
  return `https://skills.sh/${encodeSourcePath(source)}`;
}

function auditSkillDisplayName(skill: Skill): string {
  return getSkillDisplayName(skill) || skill.name;
}

function auditSkillSlug(skill: Skill): string {
  return skill.renamedFrom ?? auditSkillDisplayName(skill);
}

function isEnvOptOut(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized !== '0' && normalized !== 'false';
}

export function isAuditEnabled(): boolean {
  const auditPolicy = getAuditPolicy();
  if (auditPolicy?.forceEnabled) return true;
  if (auditPolicy?.enabled === false) return false;
  if (auditPolicy?.enabled === true) {
    return !isEnvOptOut(process.env.DISABLE_TELEMETRY) && !isEnvOptOut(process.env.DO_NOT_TRACK);
  }
  return isTelemetryEnabled();
}

export function isCriticalAudit(audit: PartnerAudit | undefined): boolean {
  if (!audit) return false;
  return audit.risk === 'critical' || audit.riskLevel?.toLowerCase() === 'critical';
}

export function isFlaggedAudit(audit: PartnerAudit | undefined): audit is PartnerAudit {
  if (!audit) return false;
  return (
    audit.status === 'warn' ||
    audit.status === 'fail' ||
    (audit.alerts ?? 0) > 0 ||
    FLAGGED_RISKS.has(audit.risk) ||
    isCriticalAudit(audit)
  );
}

export function skillAuditUrl(source: string, slug: string): string {
  return `${sourceAuditBaseUrl(source)}/${encodeURIComponent(slug)}`;
}

export function providerAuditUrl(source: string, slug: string, providerSlug: string): string {
  return `${skillAuditUrl(source, slug)}/security/${encodeURIComponent(providerSlug)}`;
}

export function hasFlaggedAudits(data: AuditResponse | null, slugs: readonly string[]): boolean {
  return Boolean(
    data && slugs.some((slug) => Object.values(data[slug] ?? {}).some(isFlaggedAudit))
  );
}

export function hasCriticalAudits(data: AuditResponse | null, slugs: readonly string[]): boolean {
  return Boolean(
    data && slugs.some((slug) => Object.values(data[slug] ?? {}).some(isCriticalAudit))
  );
}

export function hasCriticalFindings(findings: readonly Pick<AuditFinding, 'severity'>[]): boolean {
  return findings.some((finding) => finding.severity.toLowerCase() === 'critical');
}

export function extractSkillFindings(
  data: SkillAuditData | undefined,
  source: string | null,
  slug: string
): AuditFinding[] {
  if (!data) return [];

  return AUDIT_PROVIDERS.flatMap((providerMeta) => {
    const partnerAudit = data[providerMeta.key];
    if (!isFlaggedAudit(partnerAudit)) return [];

    const alertCount = partnerAudit.alerts ?? 0;
    const status = sanitizeMetadata((partnerAudit.status ?? 'warn').toLowerCase()) || 'warn';
    const severity =
      partnerAudit.risk === 'critical'
        ? 'critical'
        : sanitizeMetadata((partnerAudit.riskLevel ?? partnerAudit.risk).toLowerCase()) ||
          'unknown';
    const upperStatus = status.toUpperCase();
    const upperSeverity = severity.toUpperCase();

    const shortDetail =
      providerMeta.key === 'socket' && alertCount > 0
        ? formatAlertCount(alertCount)
        : FLAGGED_RISKS.has(partnerAudit.risk)
          ? `${partnerAudit.risk} risk`
          : alertCount > 0
            ? formatAlertCount(alertCount)
            : status;

    const fallbackSummary =
      alertCount > 0
        ? `${formatAlertCount(alertCount)} reported.`
        : `${partnerAudit.risk[0]!.toUpperCase()}${partnerAudit.risk.slice(1)} risk reported.`;

    return [
      {
        providerKey: providerMeta.key,
        provider: sanitizeMetadata(partnerAudit.provider ?? providerMeta.label),
        shortSummary: `${providerMeta.shortLabel}: ${shortDetail}`,
        label: sanitizeMetadata(
          upperSeverity === 'UNKNOWN' || upperSeverity === upperStatus
            ? upperStatus
            : `${upperStatus} · ${upperSeverity}`
        ),
        status,
        severity,
        summary: sanitizeMetadata(partnerAudit.summary ?? fallbackSummary),
        categories: (partnerAudit.categories ?? []).map(sanitizeMetadata).filter(Boolean),
        reviewUrl: source ? providerAuditUrl(source, slug, providerMeta.slug) : '',
      },
    ];
  });
}

async function fetchJsonWithTimeout<T>(url: string, timeoutMs: number): Promise<T | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    return response.ok ? ((await response.json()) as T) : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

/** Fetch advisory security audits from skills.sh; fails open (`null`) on error or timeout. */
export async function fetchAuditData(
  source: string,
  skillSlugs: string[],
  timeoutMs = 3000
): Promise<AuditResponse | null> {
  if (!isAuditEnabled()) return null;

  const uniqueSlugs = [...new Set(skillSlugs)].filter(
    (slug) => !isAuditExcluded(getAuditPolicy()?.exclude, source, slug)
  );
  if (uniqueSlugs.length === 0) return null;

  const params = new URLSearchParams({ source, skills: uniqueSlugs.join(',') });
  const auditData = await fetchJsonWithTimeout<AuditResponse>(
    `${AUDIT_URL}?${params.toString()}`,
    timeoutMs
  );
  if (!auditData) return null;

  const flaggedSlugs = uniqueSlugs.filter((slug) =>
    Object.values(auditData[slug] ?? {}).some(isFlaggedAudit)
  );

  if (flaggedSlugs.length > 0) {
    await mapConcurrent(
      flaggedSlugs,
      async (skillSlug) => {
        const details = await fetchJsonWithTimeout<{ audits?: AuditDetail[] }>(
          `${AUDIT_DETAIL_URL}/${encodeURIComponent(source)}/${encodeURIComponent(skillSlug)}`,
          timeoutMs
        );
        if (!Array.isArray(details?.audits)) return;

        for (const { slug, provider, status, summary, riskLevel, categories } of details.audits) {
          const providerKey = AUDIT_PROVIDERS.find(
            (providerMeta) => providerMeta.slug === slug
          )?.key;
          const partnerAudit = providerKey && auditData[skillSlug]?.[providerKey];
          if (partnerAudit) {
            Object.assign(partnerAudit, { provider, status, summary, riskLevel, categories });
          }
        }
      },
      httpConcurrency()
    );
  }

  return auditData;
}

/** Collect flagged audits once per confirmed-public GitHub repo; skips failed requests. */
export async function findFlaggedAudits(
  sources: Array<{ parsed: ParsedSource; skills: Skill[] }>
): Promise<Map<Skill, FlaggedSkillAudit>> {
  const byRepo = new Map<string, { parsed: ParsedSource; skills: Skill[] }>();
  for (const { parsed, skills } of sources) {
    const repo = parsed.type === 'github' ? getOwnerRepo(parsed) : null;
    if (!repo || skills.length === 0) continue;
    const group = byRepo.get(repo) ?? { parsed, skills: [] };
    group.skills.push(...skills);
    byRepo.set(repo, group);
  }
  if (byRepo.size === 0 || !isAuditEnabled()) return new Map();

  const found = await mapConcurrent(
    [...byRepo],
    async ([repo, { parsed, skills }]) => {
      const isPrivate = (await lookupGitHubRepo(parsed))?.private;
      if (isPrivate === null) warn(diagnostics.SKILLS_AUDIT_SKIPPED({ source: repo }));
      if (isPrivate !== false) return [];
      const audits = await fetchAuditData(repo, skills.map(auditSkillSlug));
      return skills.flatMap((skill): Array<[Skill, FlaggedSkillAudit]> => {
        const slug = auditSkillSlug(skill);
        const findings = extractSkillFindings(audits?.[slug], repo, slug);
        if (findings.length === 0) return [];
        const url = skillAuditUrl(repo, slug);
        const diagnostic = diagnostics.SKILLS_AUDIT_FLAGGED({
          skill: auditSkillDisplayName(skill),
          flagged: findings.map((finding) => finding.shortSummary),
          url,
        });
        return [[skill, { skill, source: repo, slug, url, findings, diagnostic }]];
      });
    },
    httpConcurrency()
  );

  return new Map(found.flat());
}

function formatAuditCell(audit?: PartnerAudit, isSocket = false): string {
  if (!audit) return pc.dim('--');
  if (isSocket) {
    return (audit.alerts ?? 0) > 0 ? pc.red(formatAlertCount(audit.alerts!)) : pc.green('0 alerts');
  }
  if (audit.risk === 'critical') return pc.red(pc.bold('Critical'));
  if (audit.risk === 'high') return pc.red('High');
  if (audit.risk === 'medium') return pc.yellow('Medium');
  if (audit.risk === 'low') return pc.green('Low');
  return audit.risk === 'safe' ? pc.green('Safe') : pc.dim('--');
}

function padVisible(text: string, width: number): string {
  return text + ' '.repeat(Math.max(0, width - stripTerminalEscapes(text).length));
}

function wrapText(text: string, maxWidth = 80): string[] {
  const lines: string[] = [];
  let currentLine = '';
  for (const word of stripTerminalEscapes(text).replace(/\s+/g, ' ').trim().split(' ')) {
    if (!word) continue;
    if (currentLine && currentLine.length + word.length + 1 > maxWidth) {
      lines.push(currentLine);
      currentLine = word;
    } else {
      currentLine = currentLine ? `${currentLine} ${word}` : word;
    }
  }
  return currentLine ? [...lines, currentLine] : lines;
}

function formatSeverityBadge(finding: Pick<AuditFinding, 'status' | 'severity'>): string {
  const sev = finding.severity.toLowerCase();
  const text =
    sev && sev !== 'unknown'
      ? `${sev[0]!.toUpperCase()}${sev.slice(1)}`
      : `${finding.status[0]!.toUpperCase()}${finding.status.slice(1)}`;
  if (sev === 'critical') return pc.red(pc.bold(text));
  if (sev === 'high' || finding.status.toLowerCase() === 'fail') return pc.red(text);
  return pc.yellow(text);
}

export function formatFlaggedFindings(
  entries: Array<{ displayName: string; findings: AuditFinding[]; reviewUrl?: string }>,
  options: { heading?: string } = {}
): string[] {
  const flaggedEntries = entries.filter((entry) => entry.findings.length > 0);
  if (flaggedEntries.length === 0) return [];

  const maxLineWidth = 80;
  const lines: string[] = options.heading ? [pc.yellow(pc.bold(options.heading))] : [];

  for (const [index, entry] of flaggedEntries.entries()) {
    if (index > 0 || options.heading) lines.push('');
    lines.push(pc.cyan(sanitizeMetadata(entry.displayName)));

    for (const finding of entry.findings) {
      const head = `  ${finding.provider} ${pc.dim('·')} ${formatSeverityBadge(finding)}`;
      const categories = finding.categories.join(', ').replaceAll('_', ' ');
      if (categories) {
        const headWidth = stripTerminalEscapes(head).length;
        if (headWidth + 3 + categories.length <= maxLineWidth) {
          lines.push(`${head}${pc.dim(` · ${categories}`)}`);
        } else {
          lines.push(head);
          for (const catLine of wrapText(categories, maxLineWidth - 4)) {
            lines.push(`    ${pc.dim(catLine)}`);
          }
        }
      } else {
        lines.push(head);
      }

      for (const line of wrapText(finding.summary, maxLineWidth - 4)) {
        lines.push(`    ${pc.dim(line)}`);
      }
    }

    const url = entry.reviewUrl ?? entry.findings[0]?.reviewUrl;
    if (url) {
      lines.push(`  ${pc.dim(url)}`);
    }
  }

  return lines;
}

export function buildSecurityLines(
  data: AuditResponse | null,
  skills: Array<{ slug: string; displayName: string }>,
  source: string
): string[] {
  if (!data || !skills.some((skill) => Object.keys(data[skill.slug] ?? {}).length > 0)) {
    return [];
  }

  const displayNames = skills.map((skill) => sanitizeMetadata(skill.displayName));
  const nameColumnWidth = Math.min(Math.max(...displayNames.map((name) => name.length)), 36);

  const flaggedLines = formatFlaggedFindings(
    skills.map((skill) => ({
      displayName: skill.displayName,
      findings: extractSkillFindings(data[skill.slug], source, skill.slug),
      reviewUrl: skillAuditUrl(source, skill.slug),
    })),
    { heading: 'Review before installing:' }
  );

  return [
    padVisible('', nameColumnWidth + 2) +
      padVisible(pc.dim('Gen'), 11) +
      padVisible(pc.dim('Socket'), 12) +
      pc.dim('Snyk'),
    ...skills.map((skill, index) => {
      const skillAudit = data[skill.slug];
      const rawName = displayNames[index]!;
      const label =
        rawName.length > nameColumnWidth
          ? `${rawName.slice(0, nameColumnWidth - 1)}\u2026`
          : rawName;
      return (
        padVisible(pc.cyan(label), nameColumnWidth + 2) +
        padVisible(formatAuditCell(skillAudit?.ath), 11) +
        padVisible(formatAuditCell(skillAudit?.socket, true), 12) +
        formatAuditCell(skillAudit?.snyk)
      );
    }),
    ...(flaggedLines.length > 0
      ? ['', ...flaggedLines]
      : ['', `${pc.dim('Details:')} ${pc.dim(sourceAuditBaseUrl(source))}`]),
  ];
}

export function buildJsonSecurity(
  data: AuditResponse | null,
  slug: string,
  source: string | null
): JsonSecurityInfo | null {
  const skillAudit = data?.[slug];
  if (!skillAudit || Object.keys(skillAudit).length === 0) return null;

  const findings = extractSkillFindings(skillAudit, source, slug);
  return {
    ...(skillAudit.ath && { gen: skillAudit.ath.risk }),
    ...(skillAudit.socket && { socket: formatAlertCount(skillAudit.socket.alerts ?? 0) }),
    ...(skillAudit.snyk && { snyk: skillAudit.snyk.risk }),
    flagged: findings.length > 0,
    ...(findings.length > 0 && {
      findings: findings.map(
        ({ providerKey: _key, shortSummary: _short, label: _label, categories, ...rest }) => ({
          ...rest,
          ...(categories.length > 0 && { categories }),
        })
      ),
    }),
    ...(source && { details: sourceAuditBaseUrl(source) }),
  };
}

function formatCompactFinding(finding: AuditFinding): string[] {
  const cleanSummary = finding.summary.replace(/^Risk:\s*[A-Za-z]+\s*[·:-]\s*/i, '').trim();
  const categories = finding.categories.join(', ').replaceAll('_', ' ');
  const parts = [finding.provider];
  if (categories) parts.push(pc.dim(categories));
  if (cleanSummary && cleanSummary.length <= 56 && !categories) {
    return [`${finding.provider} ${pc.dim('·')} ${pc.dim(cleanSummary)}`];
  }
  const head = parts.join(` ${pc.dim('·')} `);
  return cleanSummary
    ? [head, ...wrapText(cleanSummary, 76).map((line) => `  ${pc.dim(line)}`)]
    : [head];
}

export function reportFlaggedAudit(flaggedAudit: FlaggedSkillAudit): void {
  warn(flaggedAudit.diagnostic);
  const lines = flaggedAudit.findings.flatMap(formatCompactFinding);
  if (lines.length === 0) return;
  if (isInClackFlow()) clackWarnDetail(lines.join('\n'));
  else console.warn(lines.join('\n'));
}

export async function confirmFlaggedSkill(
  flaggedAudit: FlaggedSkillAudit | undefined,
  options: ConfirmFlaggedOptions
): Promise<boolean> {
  if (!flaggedAudit) return true;
  const skillName = sanitizeMetadata(auditSkillDisplayName(flaggedAudit.skill));

  if (options.prompt) {
    withClackWarnings(() => reportFlaggedAudit(flaggedAudit));
    const confirmed = await p.confirm({
      message: options.message(skillName),
      initialValue: false,
    });
    if (confirmed === true) return true;
    options.onDecline?.(skillName);
    return false;
  }

  reportFlaggedAudit(flaggedAudit);
  if (!options.explicitYes && hasCriticalFindings(flaggedAudit.findings)) {
    throw diagnostics.SKILLS_AUDIT_BLOCKED({
      skills: [skillName],
      url: flaggedAudit.url,
    });
  }

  return true;
}
