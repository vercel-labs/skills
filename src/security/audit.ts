import * as p from '@clack/prompts';
import type { Diagnostic } from 'nostics';
import { diagnostics, warn } from '../diagnostics.ts';
import { getSkillDisplayName } from '../skills/discovery.ts';
import { sanitizeMetadata, stripTerminalEscapes } from '../skills/sanitize.ts';
import { getOwnerRepo, lookupGitHubRepo } from '../sources/parser.ts';
import type { ParsedSource, Skill } from '../types.ts';
import { pc } from '../ui/color.ts';
import { httpConcurrency, mapConcurrent } from '../utils/concurrency.ts';
import { isEnabled as isTelemetryEnabled } from '../utils/telemetry.ts';
import { isAuditExcluded } from '../config/schema.ts';

const AUDIT_URL = 'https://www.skills.sh/tele/audit';
const AUDIT_DETAIL_URL = 'https://skills.sh/api/v1/skills/audit';

const FLAGGED_RISKS = new Set(['medium', 'high', 'critical']);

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

export const AUDIT_PROVIDERS = [
  { key: 'ath', shortLabel: 'Gen', label: 'Gen Agent Trust Hub', slug: 'agent-trust-hub' },
  { key: 'socket', shortLabel: 'Socket', label: 'Socket', slug: 'socket' },
  { key: 'snyk', shortLabel: 'Snyk', label: 'Snyk', slug: 'snyk' },
] as const;

export type AuditProvider = (typeof AUDIT_PROVIDERS)[number];
export type AuditProviderKey = AuditProvider['key'];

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

type AuditDetail = Pick<
  PartnerAudit,
  'provider' | 'status' | 'summary' | 'riskLevel' | 'categories'
> & {
  slug: string;
};

export interface AuditPolicy {
  enabled?: boolean;
  /** Force audits on even when DISABLE_TELEMETRY/DO_NOT_TRACK is set (CLI `--audit`). */
  forceEnabled?: boolean;
  exclude?: readonly string[];
}

let auditPolicy: AuditPolicy | undefined;

export function setAuditPolicy(policy: AuditPolicy | undefined): void {
  auditPolicy = policy;
}

function isEnvOptOut(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized !== '0' && normalized !== 'false';
}

export function isAuditEnabled(): boolean {
  if (auditPolicy?.forceEnabled) return true;
  if (auditPolicy?.enabled === false) return false;
  if (auditPolicy?.enabled === true) {
    return !isEnvOptOut(process.env.DISABLE_TELEMETRY) && !isEnvOptOut(process.env.DO_NOT_TRACK);
  }
  return isTelemetryEnabled();
}

export function isFlaggedAudit(audit: PartnerAudit | undefined): audit is PartnerAudit {
  if (!audit) return false;
  return (
    audit.status === 'warn' ||
    audit.status === 'fail' ||
    (audit.alerts ?? 0) > 0 ||
    FLAGGED_RISKS.has(audit.risk)
  );
}

function encodeSourcePath(source: string): string {
  return source.split('/').map(encodeURIComponent).join('/');
}

export function skillAuditUrl(source: string, slug: string): string {
  return `https://skills.sh/${encodeSourcePath(source)}/${encodeURIComponent(slug)}`;
}

export function providerAuditUrl(source: string, slug: string, providerSlug: string): string {
  return `${skillAuditUrl(source, slug)}/security/${encodeURIComponent(providerSlug)}`;
}

function auditSkillDisplayName(skill: Skill): string {
  return getSkillDisplayName(skill) || skill.name;
}

function auditSkillSlug(skill: Skill): string {
  return skill.renamedFrom ?? auditSkillDisplayName(skill);
}

function auditWarningLabel(status: string, severity: string): string {
  const upperStatus = status.toUpperCase();
  const upperSeverity = severity.toUpperCase();
  const label =
    upperSeverity === 'UNKNOWN' || upperSeverity === upperStatus
      ? upperStatus
      : `${upperStatus} · ${upperSeverity}`;
  return sanitizeMetadata(label);
}

function auditWarningSummary(audit: PartnerAudit): string {
  if (audit.summary) return audit.summary;
  if ((audit.alerts ?? 0) > 0) {
    return `${audit.alerts} alert${audit.alerts === 1 ? '' : 's'} reported.`;
  }
  return `${audit.risk.charAt(0).toUpperCase()}${audit.risk.slice(1)} risk reported.`;
}

function formatShortSummary(provider: AuditProvider, audit: PartnerAudit, status: string): string {
  const alerts = audit.alerts ?? 0;
  if (provider.key === 'socket' && alerts > 0) {
    return `${provider.shortLabel}: ${alerts} alert${alerts !== 1 ? 's' : ''}`;
  }
  if (FLAGGED_RISKS.has(audit.risk)) {
    return `${provider.shortLabel}: ${audit.risk} risk`;
  }
  if (alerts > 0) {
    return `${provider.shortLabel}: ${alerts} alert${alerts !== 1 ? 's' : ''}`;
  }
  return `${provider.shortLabel}: ${status}`;
}

export function extractSkillFindings(
  data: SkillAuditData | undefined,
  source: string | null,
  slug: string
): AuditFinding[] {
  if (!data) return [];
  return AUDIT_PROVIDERS.flatMap((providerMeta) => {
    const audit = data[providerMeta.key];
    if (!isFlaggedAudit(audit)) return [];

    const provider = sanitizeMetadata(audit.provider ?? providerMeta.label);
    const status = sanitizeMetadata((audit.status ?? 'warn').toLowerCase()) || 'warn';
    const severity = sanitizeMetadata((audit.riskLevel ?? audit.risk).toLowerCase()) || 'unknown';
    const categories = (audit.categories ?? []).map((c) => sanitizeMetadata(c)).filter(Boolean);

    return [
      {
        providerKey: providerMeta.key,
        provider,
        shortSummary: formatShortSummary(providerMeta, audit, status),
        label: auditWarningLabel(status, severity),
        status,
        severity,
        summary: sanitizeMetadata(auditWarningSummary(audit)),
        categories,
        reviewUrl: source ? providerAuditUrl(source, slug, providerMeta.slug) : '',
      },
    ];
  });
}

export function hasFlaggedAudits(
  auditData: AuditResponse | null,
  slugs: readonly string[]
): boolean {
  if (!auditData) return false;
  return slugs.some((slug) => Object.values(auditData[slug] ?? {}).some(isFlaggedAudit));
}

async function fetchSkillAuditDetails(
  source: string,
  skillSlug: string,
  timeoutMs: number
): Promise<{ audits?: AuditDetail[] } | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(
      `${AUDIT_DETAIL_URL}/${encodeURIComponent(source)}/${encodeURIComponent(skillSlug)}`,
      { signal: controller.signal }
    );
    if (!response.ok) return null;
    return (await response.json()) as { audits?: AuditDetail[] };
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Fetch security audit results for skills from the audit API.
 * Enriches flagged skills with provider details; returns null on compact error
 * or timeout so security checks remain advisory and fail-open.
 */
export async function fetchAuditData(
  source: string,
  skillSlugs: string[],
  timeoutMs = 3000
): Promise<AuditResponse | null> {
  if (!isAuditEnabled()) return null;
  const uniqueSlugs = [...new Set(skillSlugs)].filter(
    (slug) => !isAuditExcluded(auditPolicy?.exclude, source, slug)
  );
  if (uniqueSlugs.length === 0) return null;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const params = new URLSearchParams({
      source,
      skills: uniqueSlugs.join(','),
    });

    const response = await fetch(`${AUDIT_URL}?${params.toString()}`, {
      signal: controller.signal,
    });

    if (!response.ok) return null;
    const auditData = (await response.json()) as AuditResponse;

    const flaggedSlugs = uniqueSlugs.filter((slug) =>
      Object.values(auditData[slug] ?? {}).some(isFlaggedAudit)
    );

    if (flaggedSlugs.length > 0) {
      await mapConcurrent(
        flaggedSlugs,
        async (skillSlug) => {
          const details = await fetchSkillAuditDetails(source, skillSlug, timeoutMs);
          if (!Array.isArray(details?.audits)) return;

          for (const { slug, provider, status, summary, riskLevel, categories } of details.audits) {
            const key = AUDIT_PROVIDERS.find((providerMeta) => providerMeta.slug === slug)?.key;
            const partnerAudit = key && auditData[skillSlug]?.[key];
            if (partnerAudit) {
              Object.assign(partnerAudit, { provider, status, summary, riskLevel, categories });
            }
          }
        },
        httpConcurrency()
      );
    }

    return auditData;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Find security audit findings for every flagged skill in `sources`.
 * Audits are only requested for repos GitHub confirms are public, once per
 * repo, and a failed request is skipped.
 */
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
      if ((await lookupGitHubRepo(parsed))?.private !== false) return [];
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

// ─── Formatting ───

function riskLabel(risk: string): string {
  switch (risk) {
    case 'critical':
      return pc.red(pc.bold('Critical Risk'));
    case 'high':
      return pc.red('High Risk');
    case 'medium':
      return pc.yellow('Med Risk');
    case 'low':
      return pc.green('Low Risk');
    case 'safe':
      return pc.green('Safe');
    default:
      return pc.dim('--');
  }
}

function socketLabel(audit: PartnerAudit | undefined): string {
  if (!audit) return pc.dim('--');
  const count = audit.alerts ?? 0;
  return count > 0 ? pc.red(`${count} alert${count !== 1 ? 's' : ''}`) : pc.green('0 alerts');
}

function wrapText(text: string, width = 88): string[] {
  const words = stripTerminalEscapes(text).replace(/\s+/g, ' ').trim().split(' ');
  const lines: string[] = [];
  let line = '';

  for (const word of words) {
    if (!word) continue;
    if (line && line.length + word.length + 1 > width) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }

  if (line) lines.push(line);
  return lines;
}

/** Pad a string to a given visible width (ignoring ANSI escape codes). */
function padEnd(str: string, width: number): string {
  const visible = stripTerminalEscapes(str);
  const pad = Math.max(0, width - visible.length);
  return str + ' '.repeat(pad);
}

export function formatFlaggedFindings(
  entries: Array<{ displayName: string; findings: AuditFinding[] }>,
  options: { heading?: string } = {}
): string[] {
  const items = entries.flatMap((entry) =>
    entry.findings.map((finding) => ({ displayName: entry.displayName, finding }))
  );
  if (items.length === 0) return [];

  const lines: string[] = [];
  if (options.heading) {
    lines.push(pc.yellow(pc.bold(options.heading)));
  }

  for (const { displayName, finding } of items) {
    const safeName = sanitizeMetadata(displayName);
    const categories = finding.categories.length
      ? ` · ${finding.categories.join(', ').replaceAll('_', ' ')}`
      : '';

    lines.push(
      `${pc.cyan(safeName)} ${pc.dim('·')} ${finding.provider} ${pc.dim('·')} ${pc.yellow(
        finding.label
      )}${pc.dim(categories)}`
    );
    for (const summaryLine of wrapText(finding.summary)) {
      lines.push(`  ${summaryLine}`);
    }
    if (finding.reviewUrl) {
      lines.push(`  ${pc.dim('Review:')} ${pc.dim(finding.reviewUrl)}`);
    }
  }

  return lines;
}

/**
 * Render a compact security table showing partner audit results, followed by
 * expanded details for any flagged findings.
 * Returns the lines to display, or empty array if no data.
 */
export function buildSecurityLines(
  auditData: AuditResponse | null,
  skills: Array<{ slug: string; displayName: string }>,
  source: string
): string[] {
  if (!auditData) return [];

  const hasAny = skills.some((s) => {
    const data = auditData[s.slug];
    return data && Object.keys(data).length > 0;
  });
  if (!hasAny) return [];

  const safeNames = skills.map((s) => sanitizeMetadata(s.displayName));
  const nameWidth = Math.min(Math.max(...safeNames.map((n) => n.length)), 36);

  const lines: string[] = [];
  const header =
    padEnd('', nameWidth + 2) +
    padEnd(pc.dim('Gen'), 18) +
    padEnd(pc.dim('Socket'), 18) +
    pc.dim('Snyk');
  lines.push(header);

  for (const [index, skill] of skills.entries()) {
    const data = auditData[skill.slug];
    const safeName = safeNames[index]!;
    const name =
      safeName.length > nameWidth ? safeName.slice(0, nameWidth - 1) + '\u2026' : safeName;

    const ath = data?.ath ? riskLabel(data.ath.risk) : pc.dim('--');
    const socket = data?.socket ? socketLabel(data.socket) : pc.dim('--');
    const snyk = data?.snyk ? riskLabel(data.snyk.risk) : pc.dim('--');

    lines.push(padEnd(pc.cyan(name), nameWidth + 2) + padEnd(ath, 18) + padEnd(socket, 18) + snyk);
  }

  const findingLines = formatFlaggedFindings(
    skills.map((skill) => ({
      displayName: skill.displayName,
      findings: extractSkillFindings(auditData[skill.slug], source, skill.slug),
    })),
    { heading: 'Review before installing:' }
  );

  if (findingLines.length > 0) {
    lines.push('');
    lines.push(...findingLines);
  }

  lines.push('');
  lines.push(`${pc.dim('Details:')} ${pc.dim(`https://skills.sh/${encodeSourcePath(source)}`)}`);

  return lines;
}

/** Build the `security` field for an `add --json` entry from partner audit data. */
export function buildJsonSecurity(
  auditData: AuditResponse | null,
  skillSlug: string,
  source: string | null
): JsonSecurityInfo | null {
  const data = auditData?.[skillSlug];
  if (!data || Object.keys(data).length === 0) return null;
  const socketAlerts = data.socket?.alerts ?? 0;
  const findings = extractSkillFindings(data, source, skillSlug);
  return {
    ...(data.ath && { gen: data.ath.risk }),
    ...(data.socket && { socket: `${socketAlerts} alert${socketAlerts !== 1 ? 's' : ''}` }),
    ...(data.snyk && { snyk: data.snyk.risk }),
    flagged: findings.length > 0,
    ...(findings.length > 0 && {
      findings: findings.map((finding) => ({
        provider: finding.provider,
        status: finding.status,
        severity: finding.severity,
        summary: finding.summary,
        ...(finding.categories.length > 0 && { categories: finding.categories }),
        reviewUrl: finding.reviewUrl,
      })),
    }),
    ...(source && { details: `https://skills.sh/${encodeSourcePath(source)}` }),
  };
}

// ─── Reporting & Consent ───

/** Emit the SKILLS_AUDIT_FLAGGED warning plus enriched finding details to stderr. */
export function reportFlaggedAudit(flagged: FlaggedSkillAudit): void {
  warn(flagged.diagnostic);
  const detailLines = formatFlaggedFindings([
    { displayName: auditSkillDisplayName(flagged.skill), findings: flagged.findings },
  ]);
  if (detailLines.length > 0) {
    console.warn(detailLines.join('\n'));
  }
}

export interface ConfirmFlaggedOptions {
  prompt: boolean;
  message: (safeName: string) => string;
  onDecline?: (safeName: string) => void;
}

/**
 * Report a flagged skill's findings and optionally require explicit consent
 * (defaulting to No) before continuing.
 */
export async function confirmFlaggedSkill(
  flagged: FlaggedSkillAudit | undefined,
  options: ConfirmFlaggedOptions
): Promise<boolean> {
  if (!flagged) return true;
  reportFlaggedAudit(flagged);
  if (!options.prompt) return true;
  const safeName = sanitizeMetadata(auditSkillDisplayName(flagged.skill));
  const confirmed = await p.confirm({
    message: options.message(safeName),
    initialValue: false,
  });
  if (confirmed !== true) {
    options.onDecline?.(safeName);
    return false;
  }
  return true;
}
