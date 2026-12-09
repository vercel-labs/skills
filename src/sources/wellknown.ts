import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { readZipArchive } from './archive.ts';
import { getSkillsShPackPath } from './skills-sh.ts';
import { diagnostics } from '../diagnostics.ts';
import { parseFrontmatter } from '../skills/frontmatter.ts';
import { sanitizeMetadata } from '../skills/sanitize.ts';
import { isInternalSkill, shouldInstallInternalSkills } from '../skills/discovery.ts';

const DISCOVERY_SCHEMA_V2 = 'https://schemas.agentskills.io/discovery/0.2.0/schema.json';
const MAX_ARCHIVE_UNPACKED_BYTES = 50 * 1024 * 1024;
const MAX_ARCHIVE_FILES = 1000;
const MAX_INDEX_BYTES = 1024 * 1024;
const MAX_SKILL_MD_BYTES = 2 * 1024 * 1024;
const TAR_BLOCK_BYTES = 512;
// Tar adds a header per entry plus end-of-archive blocks on top of the file bytes.
const MAX_TAR_BYTES = MAX_ARCHIVE_UNPACKED_BYTES + (MAX_ARCHIVE_FILES + 4) * TAR_BLOCK_BYTES;

/** Read a response body, failing as soon as it grows past `maxBytes`. */
async function readResponseBytes(response: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw diagnostics.SKILLS_WELLKNOWN_ARCHIVE_TOO_LARGE();
  }

  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) throw diagnostics.SKILLS_WELLKNOWN_ARCHIVE_TOO_LARGE();
    return bytes;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw diagnostics.SKILLS_WELLKNOWN_ARCHIVE_TOO_LARGE();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** Artifacts must use https:, or http: only when the index itself was fetched over http:. */
function isAllowedArtifactUrl(artifactUrl: string, indexUrl: string): boolean {
  const { protocol } = new URL(artifactUrl);
  return protocol === 'https:' || (protocol === 'http:' && new URL(indexUrl).protocol === 'http:');
}
const DISCOVERY_TIMEOUT_MS = 10_000;
/** Bounds each skill file download, matching download.ts. */
const FILE_FETCH_TIMEOUT_MS = 30_000;

/**
 * Represents a parsed skill from a remote host.
 * Different hosts may have different ways of identifying skills.
 */
export interface RemoteSkill {
  /** Display name of the skill (from frontmatter) */
  name: string;
  /** Description of the skill (from frontmatter) */
  description: string;
  /** Full markdown content including frontmatter */
  content: string;
  /** The identifier used for installation directory name */
  installName: string;
  /** The original source URL */
  sourceUrl: string;
  /** Any additional metadata from frontmatter */
  metadata?: Record<string, unknown>;
}

/**
 * Result of attempting to match a URL to a provider.
 */
export interface ProviderMatch {
  /** Whether the URL matches this provider */
  matches: boolean;
  /** The source identifier for telemetry/storage (e.g., "mintlify/bun.com", "huggingface/hf-skills/hf-jobs") */
  sourceIdentifier?: string;
}

/**
 * Interface for remote SKILL.md host providers.
 * Each provider knows how to:
 * - Detect if a URL belongs to it
 * - Fetch and parse SKILL.md files
 * - Convert URLs to raw content URLs
 * - Provide source identifiers for telemetry
 */
export interface HostProvider {
  /** Unique identifier for this provider (e.g., "mintlify", "huggingface", "github") */
  readonly id: string;

  /** Display name for this provider */
  readonly displayName: string;

  /**
   * Check if a URL matches this provider.
   * @param url - The URL to check
   * @returns Match result with optional source identifier
   */
  match(url: string): ProviderMatch;

  /**
   * Fetch and parse a SKILL.md file from the given URL.
   * @param url - The URL to the SKILL.md file
   * @returns The parsed skill or null if invalid/not found
   */
  fetchSkill(url: string): Promise<RemoteSkill | null>;

  /**
   * Convert a user-facing URL to a raw content URL.
   * For example, GitHub blob URLs to raw.githubusercontent.com URLs.
   * @param url - The URL to convert
   * @returns The raw content URL
   */
  toRawUrl(url: string): string;

  /**
   * Get the source identifier for telemetry/storage.
   * This should be a stable identifier that can be used to group
   * skills from the same source.
   * @param url - The original URL
   * @returns Source identifier (e.g., "mintlify/bun.com", "huggingface/hf-skills/hf-jobs")
   */
  getSourceIdentifier(url: string): string;
}

/**
 * Legacy index.json structure for well-known skills.
 * This is the pre-0.2.0 format used by existing publishers.
 */
export interface WellKnownIndexV1 {
  skills: WellKnownSkillEntryV1[];
}

/**
 * Represents a legacy skill entry in index.json.
 */
export interface WellKnownSkillEntryV1 {
  /** Skill identifier. Must match the directory name. */
  name: string;
  /** Brief description of what the skill does. */
  description: string;
  /** Array of all files in the skill directory. */
  files: string[];
}

/**
 * Current v0.2.0 well-known discovery index.
 */
export interface WellKnownIndexV2 {
  $schema: typeof DISCOVERY_SCHEMA_V2;
  skills: WellKnownSkillEntryV2[];
}

/**
 * Represents a v0.2.0 skill artifact entry in index.json.
 */
export interface WellKnownSkillEntryV2 {
  name: string;
  type: 'skill-md' | 'archive';
  description: string;
  url: string;
  digest: string;
}

export type WellKnownIndex = WellKnownIndexV1 | WellKnownIndexV2;
export type WellKnownSkillEntry = WellKnownSkillEntryV1 | WellKnownSkillEntryV2;
export type WellKnownFileContent = string | Uint8Array;

export type NormalizedWellKnownEntry =
  | {
      version: '0.1.0';
      name: string;
      description: string;
      files: string[];
      baseUrl: string;
      wellKnownPath: string;
      indexEntry: WellKnownSkillEntryV1;
    }
  | {
      version: '0.2.0';
      name: string;
      description: string;
      type: 'skill-md' | 'archive';
      artifactUrl: string;
      digest: string;
      indexEntry: WellKnownSkillEntryV2;
    };

function legacySkillUrls(entry: Extract<NormalizedWellKnownEntry, { version: '0.1.0' }>) {
  const directory = `${entry.baseUrl.replace(/\/$/, '')}/${entry.wellKnownPath}/${entry.name}`;
  return { directory, skillMd: `${directory}/SKILL.md` };
}

/** The URL an installation records for this index entry. */
export function wellKnownEntrySourceUrl(entry: NormalizedWellKnownEntry): string {
  return entry.version === '0.2.0' ? entry.artifactUrl : legacySkillUrls(entry).skillMd;
}

/**
 * Represents a skill with all installable files fetched from a well-known endpoint.
 */
export interface WellKnownSkill extends RemoteSkill {
  /** All files in the skill, keyed by relative path */
  files: Map<string, WellKnownFileContent>;
  executables?: ReadonlySet<string>;
  /** The entry from index.json */
  indexEntry: WellKnownSkillEntry;
}

/** Skill metadata available before downloading legacy supporting files. */
export interface DiscoveredWellKnownSkill extends RemoteSkill {
  filePaths: string[];
  load(): Promise<WellKnownSkill>;
}

export interface FetchAllSkillsOptions {
  /** Include skills marked with metadata.internal: true. */
  includeInternal?: boolean;
}

/** A fetched and normalized index, with the base URL and well-known path it was found at. */
interface ResolvedWellKnownIndex {
  index: WellKnownIndex;
  entries: NormalizedWellKnownEntry[];
  resolvedBaseUrl: string;
  resolvedWellKnownPath: string;
  indexUrl: string;
}

/**
 * Well-known skills provider using RFC 8615 well-known URIs.
 *
 * Supports both:
 * - v0.2.0: $schema + type/url/digest single-artifact model
 * - legacy/v0.1.0: name/description/files directory model
 *
 * Organizations can publish skills at:
 * https://example.com/.well-known/agent-skills/  (preferred)
 * https://example.com/.well-known/skills/         (legacy fallback)
 *
 * The provider first checks /.well-known/agent-skills/index.json,
 * then falls back to /.well-known/skills/index.json. For compatibility with
 * existing publishers, it also preserves the historical path-relative probing
 * behavior for URLs such as https://example.com/docs.
 */
export class WellKnownProvider implements HostProvider {
  readonly id = 'well-known';
  readonly displayName = 'Well-Known Skills';

  private readonly WELL_KNOWN_PATHS = ['.well-known/agent-skills', '.well-known/skills'] as const;
  private readonly INDEX_FILE = 'index.json';

  /**
   * Check if a URL could be a well-known skills endpoint.
   * This is a fallback provider - it matches any HTTP(S) URL that is not
   * a recognized pattern (GitHub, GitLab, owner/repo shorthand, etc.)
   */
  match(url: string): ProviderMatch {
    if (!url.startsWith('http://') && !url.startsWith('https://')) {
      return { matches: false };
    }

    try {
      const parsed = new URL(url);
      const excludedHosts = ['github.com', 'gitlab.com', 'huggingface.co'];
      if (excludedHosts.includes(parsed.hostname)) {
        return { matches: false };
      }

      return {
        matches: true,
        sourceIdentifier: `wellknown/${parsed.hostname}`,
      };
    } catch {
      return { matches: false };
    }
  }

  /**
   * Fetch the skills index from a well-known endpoint.
   * Tries /.well-known/agent-skills/index.json first, then falls back to
   * /.well-known/skills/index.json. For each path, tries path-relative
   * first, then root .well-known.
   */
  async fetchIndex(
    baseUrl: string,
    options?: { updateCheck?: boolean }
  ): Promise<ResolvedWellKnownIndex | null> {
    const candidates = await this.fetchIndexCandidates(baseUrl, options);
    return candidates[0] ?? null;
  }

  private async fetchIndexCandidates(
    baseUrl: string,
    options?: { updateCheck?: boolean }
  ): Promise<ResolvedWellKnownIndex[]> {
    try {
      const parsed = new URL(baseUrl);
      const basePath = parsed.pathname.replace(/\/$/, '');
      const sourceBaseUrl = `${parsed.protocol}//${parsed.host}${basePath}`;
      const isPackPage = basePath === getSkillsShPackPath(parsed);
      const signal = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS);

      const urlsToTry: Array<{
        indexUrl: string;
        baseUrl: string;
        wellKnownPath: string;
      }> = [];

      for (const wellKnownPath of this.WELL_KNOWN_PATHS) {
        urlsToTry.push({
          indexUrl: `${sourceBaseUrl}/${wellKnownPath}/${this.INDEX_FILE}`,
          baseUrl: sourceBaseUrl,
          wellKnownPath,
        });

        if (basePath && basePath !== '') {
          urlsToTry.push({
            indexUrl: `${parsed.protocol}//${parsed.host}/${wellKnownPath}/${this.INDEX_FILE}`,
            baseUrl: `${parsed.protocol}//${parsed.host}`,
            wellKnownPath,
          });
        }
      }

      const probeResults = await Promise.all(
        urlsToTry.map(async ({ indexUrl, baseUrl: resolvedBase, wellKnownPath }) => {
          try {
            const response = await fetch(indexUrl, {
              signal,
              ...(options?.updateCheck ? { headers: { 'X-Skills-Update-Check': '1' } } : {}),
            });
            if (!response.ok) {
              return {
                candidate: null,
                rateLimitedUrl:
                  response.status === 429 && isPackPage && resolvedBase === sourceBaseUrl
                    ? indexUrl
                    : undefined,
              };
            }

            const rawIndex = JSON.parse(
              new TextDecoder().decode(await readResponseBytes(response, MAX_INDEX_BYTES))
            ) as unknown;
            const normalized = this.normalizeIndex(rawIndex, indexUrl, wellKnownPath);
            if (!normalized) return { candidate: null, rateLimitedUrl: undefined };

            return {
              candidate: {
                ...normalized,
                resolvedBaseUrl: resolvedBase,
                resolvedWellKnownPath: wellKnownPath,
                indexUrl,
              } satisfies ResolvedWellKnownIndex,
              rateLimitedUrl: undefined,
            };
          } catch {
            return { candidate: null, rateLimitedUrl: undefined };
          }
        })
      );

      const candidates: ResolvedWellKnownIndex[] = [];
      let rateLimitedIndexUrl: string | undefined;
      for (const { candidate, rateLimitedUrl } of probeResults) {
        if (rateLimitedUrl) rateLimitedIndexUrl ??= rateLimitedUrl;
        if (candidate) candidates.push(candidate);
      }

      if (
        rateLimitedIndexUrl &&
        !candidates.some((candidate) => candidate.resolvedBaseUrl === sourceBaseUrl)
      ) {
        throw diagnostics.SKILLS_WELLKNOWN_INDEX_RATE_LIMITED({ url: rateLimitedIndexUrl });
      }
      return candidates;
    } catch (error) {
      if (diagnostics.SKILLS_WELLKNOWN_INDEX_RATE_LIMITED.is(error)) throw error;
      return [];
    }
  }

  private normalizeIndex(
    rawIndex: unknown,
    indexUrl: string,
    resolvedWellKnownPath: string
  ): { index: WellKnownIndex; entries: NormalizedWellKnownEntry[] } | null {
    if (!rawIndex || typeof rawIndex !== 'object') return null;

    const record = rawIndex as Record<string, unknown>;
    if (!Array.isArray(record.skills)) return null;

    const schema = record.$schema;

    if (schema === DISCOVERY_SCHEMA_V2) {
      const entries: NormalizedWellKnownEntry[] = [];
      const v2Entries: WellKnownSkillEntryV2[] = [];

      for (const entry of record.skills) {
        if (!this.isValidSkillEntryV2(entry)) continue;

        const artifactUrl = new URL(entry.url, indexUrl).toString();
        if (!isAllowedArtifactUrl(artifactUrl, indexUrl)) continue;
        entries.push({
          version: '0.2.0',
          name: entry.name,
          description: entry.description,
          type: entry.type,
          artifactUrl,
          digest: entry.digest,
          indexEntry: entry,
        });
        v2Entries.push(entry);
      }

      if (entries.length === 0) return null;
      return { index: { $schema: DISCOVERY_SCHEMA_V2, skills: v2Entries }, entries };
    }

    // Per the v0.2.0 draft, an absent $schema means legacy/v0.1.0.
    // Unknown schemas are not processed because the shape may have changed incompatibly.
    if (schema !== undefined) return null;

    const v1Entries: WellKnownSkillEntryV1[] = [];
    const entries: NormalizedWellKnownEntry[] = [];

    // Preserve legacy all-or-nothing validation behavior for the old files[] format.
    for (const entry of record.skills) {
      if (!this.isValidSkillEntryV1(entry)) return null;
      v1Entries.push(entry);
      entries.push({
        version: '0.1.0',
        name: entry.name,
        description: entry.description,
        files: entry.files,
        baseUrl: this.getLegacySkillBaseUrl(indexUrl, resolvedWellKnownPath),
        wellKnownPath: resolvedWellKnownPath,
        indexEntry: entry,
      });
    }

    return { index: { skills: v1Entries }, entries };
  }

  private getLegacySkillBaseUrl(indexUrl: string, wellKnownPath: string): string {
    const parsed = new URL(indexUrl);
    const marker = `/${wellKnownPath}/${this.INDEX_FILE}`;
    return `${parsed.protocol}//${parsed.host}${parsed.pathname.slice(0, -marker.length)}`;
  }

  private isValidSkillName(name: unknown): name is string {
    if (typeof name !== 'string') return false;
    if (name.length < 1 || name.length > 64) return false;
    if (!/^[a-z0-9-]+$/.test(name)) return false;
    if (name.startsWith('-') || name.endsWith('-')) return false;
    if (name.includes('--')) return false;
    return true;
  }

  private isSafeLegacyFilePath(filePath: unknown): filePath is string {
    if (typeof filePath !== 'string' || filePath.length === 0) return false;
    // Preserve existing stricter legacy behavior: reject absolute paths, Windows absolute-ish
    // paths, and any occurrence of "..".
    if (filePath.startsWith('/') || filePath.startsWith('\\') || filePath.includes('..')) {
      return false;
    }
    if (filePath.includes('\0')) return false;
    return true;
  }

  /** Validate a legacy skill entry from the index. */
  private isValidSkillEntryV1(entry: unknown): entry is WellKnownSkillEntryV1 {
    if (!entry || typeof entry !== 'object') return false;

    const e = entry as Record<string, unknown>;
    if (!this.isValidSkillName(e.name)) return false;
    if (typeof e.description !== 'string' || !e.description) return false;
    if (!Array.isArray(e.files) || e.files.length === 0) return false;

    for (const file of e.files) {
      if (!this.isSafeLegacyFilePath(file)) return false;
    }

    const hasSkillMd = e.files.some((f) => typeof f === 'string' && f.toLowerCase() === 'skill.md');
    return hasSkillMd;
  }

  /** Validate a v0.2.0 skill entry from the index. */
  private isValidSkillEntryV2(entry: unknown): entry is WellKnownSkillEntryV2 {
    if (!entry || typeof entry !== 'object') return false;

    const e = entry as Record<string, unknown>;
    if (!this.isValidSkillName(e.name)) return false;
    if (typeof e.description !== 'string' || !e.description || e.description.length > 1024) {
      return false;
    }
    if (e.type !== 'skill-md' && e.type !== 'archive') return false;
    if (typeof e.url !== 'string' || !e.url) return false;
    if (typeof e.digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(e.digest)) return false;

    try {
      // Ensure URL is resolvable as either absolute or relative.
      new URL(e.url, 'https://example.com/.well-known/agent-skills/index.json');
    } catch {
      return false;
    }

    return true;
  }

  /** Fetch a single skill from a well-known endpoint. */
  async fetchSkill(url: string): Promise<RemoteSkill | null> {
    try {
      const parsed = new URL(url);
      const candidates = await this.fetchIndexCandidates(url);

      for (const result of candidates) {
        const { entries } = result;
        let skillName: string | null = null;

        const pathMatch = parsed.pathname.match(
          /\/.well-known\/(?:agent-skills|skills)\/([^/]+)\/?$/
        );
        if (pathMatch && pathMatch[1] && pathMatch[1] !== 'index.json') {
          skillName = pathMatch[1];
        } else if (entries.length === 1) {
          skillName = entries[0]!.name;
        }

        if (!skillName) continue;

        const skillEntry = entries.find((s) => s.name === skillName);
        if (!skillEntry) continue;

        const skill = await this.fetchSkillByEntry(skillEntry);
        if (skill) return skill;
      }

      return null;
    } catch (error) {
      if (diagnostics.is(error)) throw error;
      return null;
    }
  }

  /**
   * Fetch a skill by its normalized index entry. Kept public for tests and
   * internal add flow; callers with legacy arguments are also supported.
   */
  async fetchSkillByEntry(
    baseUrlOrEntry: string | NormalizedWellKnownEntry,
    legacyEntry?: WellKnownSkillEntryV1,
    legacyWellKnownPath?: string
  ): Promise<WellKnownSkill | null> {
    if (typeof baseUrlOrEntry === 'string') {
      if (!legacyEntry) return null;
      return this.fetchLegacySkillByEntry({
        version: '0.1.0',
        name: legacyEntry.name,
        description: legacyEntry.description,
        files: legacyEntry.files,
        baseUrl: baseUrlOrEntry,
        wellKnownPath: legacyWellKnownPath ?? this.WELL_KNOWN_PATHS[0],
        indexEntry: legacyEntry,
      });
    }

    if (baseUrlOrEntry.version === '0.1.0') {
      return this.fetchLegacySkillByEntry(baseUrlOrEntry);
    }

    return this.fetchArtifactSkillByEntry(baseUrlOrEntry);
  }

  private async fetchLegacySkillByEntry(
    entry: Extract<NormalizedWellKnownEntry, { version: '0.1.0' }>
  ): Promise<WellKnownSkill | null> {
    const skill = await this.discoverLegacySkillByEntry(entry);
    return skill ? skill.load() : null;
  }

  private async discoverLegacySkillByEntry(
    entry: Extract<NormalizedWellKnownEntry, { version: '0.1.0' }>
  ): Promise<DiscoveredWellKnownSkill | null> {
    try {
      const { directory: skillBaseUrl, skillMd: skillMdUrl } = legacySkillUrls(entry);
      const response = await fetch(skillMdUrl, {
        signal: AbortSignal.timeout(FILE_FETCH_TIMEOUT_MS),
      });
      if (!response.ok) return null;

      const content = new TextDecoder().decode(
        await readResponseBytes(response, MAX_SKILL_MD_BYTES)
      );
      const { data } = parseFrontmatter(content);
      if (typeof data.name !== 'string' || typeof data.description !== 'string') return null;

      const otherFiles = entry.files.filter((f) => f.toLowerCase() !== 'skill.md');
      const skill = this.createSkill({
        name: data.name,
        description: data.description,
        content,
        installName: entry.name,
        sourceUrl: skillMdUrl,
        metadata: data.metadata,
        files: new Map([['SKILL.md', content]]),
        indexEntry: entry.indexEntry,
      });

      return {
        ...skill,
        filePaths: ['SKILL.md', ...otherFiles],
        async load() {
          const fileBudget = { bytes: new TextEncoder().encode(content).byteLength };
          const fileResults = await Promise.all(
            otherFiles.map(async (filePath) => {
              let status: number | undefined;
              try {
                const fileResponse = await fetch(`${skillBaseUrl}/${filePath}`, {
                  signal: AbortSignal.timeout(FILE_FETCH_TIMEOUT_MS),
                });
                if (fileResponse.ok) {
                  const bytes = await readResponseBytes(
                    fileResponse,
                    MAX_ARCHIVE_UNPACKED_BYTES - fileBudget.bytes
                  );
                  fileBudget.bytes += bytes.byteLength;
                  return [filePath, bytes] as const;
                }
                status = fileResponse.status;
              } catch {
                // Network and body-read failures leave the skill just as incomplete.
              }
              throw diagnostics.SKILLS_WELLKNOWN_FILE_FETCH_FAILED({
                skill: sanitizeMetadata(entry.name),
                path: sanitizeMetadata(filePath),
                status,
              });
            })
          );
          return { ...skill, files: new Map([...skill.files, ...fileResults]) };
        },
      };
    } catch {
      return null;
    }
  }

  private async fetchArtifactSkillByEntry(
    entry: Extract<NormalizedWellKnownEntry, { version: '0.2.0' }>
  ) {
    try {
      const response = await fetch(entry.artifactUrl, {
        signal: AbortSignal.timeout(FILE_FETCH_TIMEOUT_MS),
      });
      if (!response.ok) return null;

      const contentType = response.headers.get('content-type') ?? '';
      const bytes = await readResponseBytes(response, MAX_ARCHIVE_UNPACKED_BYTES);
      const actualDigest = this.computeDigest(bytes);
      if (actualDigest !== entry.digest) {
        throw diagnostics.SKILLS_WELLKNOWN_DIGEST_MISMATCH({
          skill: entry.name,
          expected: entry.digest,
          actual: actualDigest,
        });
      }

      // A `skill-md` artifact is the SKILL.md itself; anything else is an archive holding one.
      const { files, executables } =
        entry.type === 'skill-md'
          ? {
              files: new Map<string, WellKnownFileContent>([['SKILL.md', bytes]]),
              executables: undefined,
            }
          : this.extractArchive(bytes, entry.artifactUrl, contentType);
      const skillMdBytes = files.get('SKILL.md');
      if (!skillMdBytes) return null;

      const content =
        typeof skillMdBytes === 'string' ? skillMdBytes : new TextDecoder().decode(skillMdBytes);
      files.set('SKILL.md', content);

      const { data } = parseFrontmatter(content);
      if (typeof data.name !== 'string' || typeof data.description !== 'string') return null;

      return this.createSkill({
        name: data.name,
        description: data.description,
        content,
        installName: entry.name,
        sourceUrl: entry.artifactUrl,
        metadata: data.metadata,
        files,
        executables,
        indexEntry: entry.indexEntry,
      });
    } catch (error) {
      if (diagnostics.SKILLS_WELLKNOWN_DIGEST_MISMATCH.is(error)) throw error;
      return null;
    }
  }

  private createSkill(input: {
    name: string;
    description: string;
    content: string;
    installName: string;
    sourceUrl: string;
    metadata: unknown;
    files: Map<string, WellKnownFileContent>;
    executables?: ReadonlySet<string>;
    indexEntry: WellKnownSkillEntry;
  }): WellKnownSkill {
    return {
      name: sanitizeMetadata(input.name),
      description: sanitizeMetadata(input.description),
      content: input.content,
      installName: input.installName,
      sourceUrl: input.sourceUrl,
      metadata:
        input.metadata && typeof input.metadata === 'object'
          ? (input.metadata as Record<string, unknown>)
          : undefined,
      files: input.files,
      executables: input.executables,
      indexEntry: input.indexEntry,
    };
  }

  /**
   * Get the path scope of a URL, if any. A URL such as https://host/s/my-list
   * is scoped to '/s/my-list'; a bare origin has no scope.
   */
  private getScope(url: string): { scopePath: string; rootBaseUrl: string } | null {
    try {
      const parsed = new URL(url);
      const scopePath = parsed.pathname.replace(/\/$/, '');
      if (!scopePath) return null;
      return { scopePath, rootBaseUrl: `${parsed.protocol}//${parsed.host}` };
    } catch {
      return null;
    }
  }

  /**
   * Discover skills before downloading legacy supporting files. Call load()
   * only after selection so unrelated download failures cannot block a skill.
   *
   * When the URL is scoped to a path, only path-relative indexes are used.
   * If the scope yields no skills but the host publishes a root index, this
   * throws SKILLS_WELLKNOWN_SCOPE_NOT_FOUND instead of silently widening to the root index and
   * installing the host's entire catalog.
   * Digest mismatches throw SKILLS_WELLKNOWN_DIGEST_MISMATCH rather than downgrading to an
   * index or download without integrity verification.
   */
  async discoverSkills(
    url: string,
    options: FetchAllSkillsOptions = {}
  ): Promise<DiscoveredWellKnownSkill[]> {
    try {
      const candidates = await this.fetchIndexCandidates(url);
      const scope = this.getScope(url);
      const scopedCandidates = scope
        ? candidates.filter((c) => c.resolvedBaseUrl !== scope.rootBaseUrl)
        : candidates;
      const includeInternal = options.includeInternal || shouldInstallInternalSkills();

      for (const result of scopedCandidates) {
        const skillPromises = result.entries.map(async (entry) => {
          if (entry.version === '0.1.0') return this.discoverLegacySkillByEntry(entry);
          // Artifact metadata lives inside the verified artifact, so it is fetched together.
          const skill = await this.fetchArtifactSkillByEntry(entry);
          return skill
            ? { ...skill, filePaths: [...skill.files.keys()], load: async () => skill }
            : null;
        });
        const results = await Promise.all(skillPromises);
        const skills = results
          .filter((s): s is DiscoveredWellKnownSkill => s !== null)
          .filter((skill) => includeInternal || !isInternalSkill(skill.metadata));
        if (skills.length > 0) return skills;
      }

      if (scope && scopedCandidates.length < candidates.length) {
        throw diagnostics.SKILLS_WELLKNOWN_SCOPE_NOT_FOUND({
          scopePath: scope.scopePath,
          rootUrl: scope.rootBaseUrl,
        });
      }

      return [];
    } catch (error) {
      if (diagnostics.is(error)) throw error;
      return [];
    }
  }

  /** Fetch every visible skill with all of its listed files. */
  async fetchAllSkills(
    url: string,
    options: FetchAllSkillsOptions = {}
  ): Promise<WellKnownSkill[]> {
    const skills = await this.discoverSkills(url, options);
    return Promise.all(skills.map((skill) => skill.load()));
  }

  private computeDigest(bytes: Uint8Array): string {
    return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  }

  private extractArchive(
    bytes: Uint8Array,
    artifactUrl: string,
    contentType: string
  ): { files: Map<string, WellKnownFileContent>; executables: Set<string> } {
    if (this.isZipArchive(bytes, artifactUrl, contentType)) {
      return readZipArchive(bytes, {
        maxExtractedBytes: MAX_ARCHIVE_UNPACKED_BYTES,
        maxEntries: MAX_ARCHIVE_FILES,
      });
    }

    if (this.isTarGzArchive(bytes, artifactUrl, contentType)) {
      return this.extractTarGz(bytes);
    }

    throw diagnostics.SKILLS_ARCHIVE_UNSUPPORTED_FORMAT();
  }

  private isZipArchive(bytes: Uint8Array, artifactUrl: string, contentType: string): boolean {
    return (
      contentType.includes('application/zip') ||
      artifactUrl.toLowerCase().endsWith('.zip') ||
      (bytes[0] === 0x50 && bytes[1] === 0x4b)
    );
  }

  private isTarGzArchive(bytes: Uint8Array, artifactUrl: string, contentType: string): boolean {
    const lower = artifactUrl.toLowerCase();
    return (
      contentType.includes('application/gzip') ||
      contentType.includes('application/x-gzip') ||
      lower.endsWith('.tar.gz') ||
      lower.endsWith('.tgz') ||
      (bytes[0] === 0x1f && bytes[1] === 0x8b)
    );
  }

  private normalizeArchivePath(rawPath: string): string | null {
    if (!rawPath || rawPath.includes('\0')) return null;
    if (rawPath.startsWith('/') || rawPath.startsWith('\\')) return null;
    if (/^[A-Za-z]:/.test(rawPath)) return null;
    if (rawPath.includes('\\')) return null;

    const parts = rawPath.split('/');
    if (parts.some((part) => part === '..')) return null;
    const normalized = parts.filter((part) => part && part !== '.');
    if (normalized.length === 0) return null;

    return normalized.join('/');
  }

  private addArchiveFile(
    files: Map<string, WellKnownFileContent>,
    path: string,
    content: Uint8Array,
    runningTotal: { bytes: number }
  ): string {
    const normalizedPath = this.normalizeArchivePath(path);
    if (!normalizedPath) throw diagnostics.SKILLS_WELLKNOWN_ARCHIVE_UNSAFE_PATH({ path });

    runningTotal.bytes += content.byteLength;
    if (runningTotal.bytes > MAX_ARCHIVE_UNPACKED_BYTES) {
      throw diagnostics.SKILLS_WELLKNOWN_ARCHIVE_TOO_LARGE();
    }
    if (files.size >= MAX_ARCHIVE_FILES) {
      throw diagnostics.SKILLS_WELLKNOWN_ARCHIVE_TOO_MANY_FILES();
    }

    files.set(normalizedPath, content);
    return normalizedPath;
  }

  private extractTarGz(bytes: Uint8Array): {
    files: Map<string, WellKnownFileContent>;
    executables: Set<string>;
  } {
    let tar: Buffer;
    try {
      tar = gunzipSync(Buffer.from(bytes), { maxOutputLength: MAX_TAR_BYTES });
    } catch (error) {
      if (
        error instanceof RangeError ||
        (error as NodeJS.ErrnoException | undefined)?.code === 'ERR_BUFFER_TOO_LARGE'
      ) {
        throw diagnostics.SKILLS_WELLKNOWN_ARCHIVE_TOO_LARGE();
      }
      throw error;
    }
    const files = new Map<string, WellKnownFileContent>();
    const executables = new Set<string>();
    const runningTotal = { bytes: 0 };
    let offset = 0;

    while (offset + 512 <= tar.length) {
      const header = tar.subarray(offset, offset + 512);
      if (header.every((byte) => byte === 0)) break;

      const name = this.readTarString(header, 0, 100);
      const mode = Number.parseInt(this.readTarString(header, 100, 8).trim(), 8);
      const sizeText = this.readTarString(header, 124, 12).trim();
      const typeFlag = header[156];
      const prefix = this.readTarString(header, 345, 155);
      const path = prefix ? `${prefix}/${name}` : name;
      const size = Number.parseInt(sizeText || '0', 8);

      if (!Number.isFinite(size) || size < 0)
        throw diagnostics.SKILLS_ARCHIVE_INVALID({ reason: 'Invalid tar entry size' });
      offset += 512;

      // Reject symlinks and hard links. Skip directories and metadata entries.
      if (typeFlag === 0x32 || typeFlag === 0x31) {
        throw diagnostics.SKILLS_ARCHIVE_LINK_ENTRY();
      }

      const isFile = typeFlag === 0 || typeFlag === 0x30;
      if (isFile) {
        if (offset + size > tar.length) {
          throw diagnostics.SKILLS_ARCHIVE_INVALID({ reason: 'Truncated tar archive' });
        }
        const content = tar.subarray(offset, offset + size);
        const filePath = this.addArchiveFile(files, path, new Uint8Array(content), runningTotal);
        if (mode & 0o111) executables.add(filePath);
        else executables.delete(filePath);
      }

      offset += Math.ceil(size / 512) * 512;
    }

    if (!files.has('SKILL.md')) throw diagnostics.SKILLS_ARCHIVE_MISSING_SKILL_MD();
    return { files, executables };
  }

  private readTarString(buffer: Uint8Array, offset: number, length: number): string {
    const slice = buffer.subarray(offset, offset + length);
    const nul = slice.indexOf(0);
    return new TextDecoder().decode(nul >= 0 ? slice.subarray(0, nul) : slice);
  }

  /**
   * Convert a user-facing URL to a skill URL.
   * For well-known, this extracts the base domain and constructs the proper path.
   * Uses agent-skills as the primary path for new URLs.
   */
  toRawUrl(url: string): string {
    try {
      const parsed = new URL(url);
      if (url.toLowerCase().endsWith('/skill.md')) {
        return url;
      }

      const primaryPath = this.WELL_KNOWN_PATHS[0];
      const pathMatch = parsed.pathname.match(
        /\/.well-known\/(?:agent-skills|skills)\/([^/]+)\/?$/
      );
      if (pathMatch && pathMatch[1]) {
        const basePath = parsed.pathname.replace(/\/.well-known\/(?:agent-skills|skills)\/.*$/, '');
        return `${parsed.protocol}//${parsed.host}${basePath}/${primaryPath}/${pathMatch[1]}/SKILL.md`;
      }

      const basePath = parsed.pathname.replace(/\/$/, '');
      return `${parsed.protocol}//${parsed.host}${basePath}/${primaryPath}/${this.INDEX_FILE}`;
    } catch {
      return url;
    }
  }

  /**
   * Get the source identifier for telemetry/storage.
   * Returns the full hostname with www. stripped.
   */
  getSourceIdentifier(url: string): string {
    try {
      const parsed = new URL(url);
      return parsed.hostname.replace(/^www\./, '');
    } catch {
      return 'unknown';
    }
  }

  /** Check if a URL has a well-known skills index. */
  async hasSkillsIndex(url: string): Promise<boolean> {
    const result = await this.fetchIndex(url);
    return result !== null;
  }
}

export function computeWellKnownSkillDigest(skill: WellKnownSkill): string {
  if ('digest' in skill.indexEntry && skill.indexEntry.digest) {
    return skill.indexEntry.digest;
  }
  const hash = createHash('sha256');
  for (const path of Array.from(skill.files.keys()).sort()) {
    hash.update(path);
    hash.update('\0');
    hash.update(skill.files.get(path)!);
    hash.update('\0');
  }
  return `sha256:${hash.digest('hex')}`;
}

export const wellKnownProvider = new WellKnownProvider();
