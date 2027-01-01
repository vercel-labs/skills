import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { ArchivePathTracker, readZipArchive } from './archive.ts';
import { getSkillsShPackPath } from './skills-sh.ts';
import { diagnostics } from '../diagnostics.ts';
import { parseFrontmatter } from '../skills/frontmatter.ts';
import { sanitizeMetadata } from '../skills/sanitize.ts';
import { isInternalSkill, shouldInstallInternalSkills } from '../skills/discovery.ts';

const DISCOVERY_SCHEMA_V2 = 'https://schemas.agentskills.io/discovery/0.2.0/schema.json';
const WELL_KNOWN_PATHS = ['.well-known/agent-skills', '.well-known/skills'] as const;
const INDEX_FILE = 'index.json';
const MAX_ARCHIVE_UNPACKED_BYTES = 50 * 1024 * 1024;
const MAX_ARCHIVE_FILES = 1000;
export const DEFAULT_MAX_INDEX_BYTES = 1024 * 1024;
export const MAX_WELLKNOWN_INDEX_BYTES = 64 * 1024 * 1024;
export const WELLKNOWN_MAX_INDEX_EXPECTED =
  'a positive byte size up to 64MiB (e.g. 8MiB, 512KiB, or 2097152)';

const SIZE_UNIT_BYTES = new Map<string, number>([
  ['b', 1],
  ['kb', 1000],
  ['kib', 1024],
  ['mb', 1000 ** 2],
  ['mib', 1024 ** 2],
  ['gb', 1000 ** 3],
  ['gib', 1024 ** 3],
]);

const MAX_SKILL_MD_BYTES = 2 * 1024 * 1024;
const TAR_BLOCK_BYTES = 512;
const MAX_TAR_BYTES = MAX_ARCHIVE_UNPACKED_BYTES + (MAX_ARCHIVE_FILES + 4) * TAR_BLOCK_BYTES;
const DISCOVERY_TIMEOUT_MS = 10_000;
const FILE_FETCH_TIMEOUT_MS = 30_000;
const SKILL_NAME_PATTERN = /^(?!.*--)[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

const decodeUtf8 = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;
const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : null;

export interface RemoteSkill {
  name: string;
  description: string;
  content: string;
  installName: string;
  sourceUrl: string;
  metadata?: Record<string, unknown>;
}

export interface ProviderMatch {
  matches: boolean;
  sourceIdentifier?: string;
}

export interface HostProvider {
  readonly id: string;
  readonly displayName: string;
  match(url: string): ProviderMatch;
  fetchSkill(url: string): Promise<RemoteSkill | null>;
  toRawUrl(url: string): string;
  getSourceIdentifier(url: string): string;
}

/** Legacy pre-0.2.0 index.json. */
export interface WellKnownIndexV1 {
  skills: WellKnownSkillEntryV1[];
}

export interface WellKnownSkillEntryV1 {
  name: string;
  description: string;
  files: string[];
}

/** v0.2.0 well-known index.json. */
export interface WellKnownIndexV2 {
  $schema: typeof DISCOVERY_SCHEMA_V2;
  skills: WellKnownSkillEntryV2[];
}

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

export type NormalizedWellKnownEntry = { name: string; description: string } & (
  | {
      version: '0.1.0';
      files: string[];
      baseUrl: string;
      wellKnownPath: string;
      indexEntry: WellKnownSkillEntryV1;
    }
  | {
      version: '0.2.0';
      type: 'skill-md' | 'archive';
      artifactUrl: string;
      digest: string;
      indexEntry: WellKnownSkillEntryV2;
    }
);

export interface WellKnownSkill extends RemoteSkill {
  files: Map<string, WellKnownFileContent>;
  executables?: ReadonlySet<string>;
  indexEntry: WellKnownSkillEntry;
}

export interface DiscoveredWellKnownSkill extends RemoteSkill {
  filePaths: string[];
  load(): Promise<WellKnownSkill>;
}

export interface FetchAllSkillsOptions {
  includeInternal?: boolean;
  maxIndexBytes?: number;
}

interface ResolvedWellKnownIndex {
  index: WellKnownIndex;
  entries: NormalizedWellKnownEntry[];
  resolvedBaseUrl: string;
  resolvedWellKnownPath: string;
  indexUrl: string;
}

let runtimeMaxIndexBytes: number | undefined;

export function parseWellKnownMaxIndexBytes(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 && value <= MAX_WELLKNOWN_INDEX_BYTES
      ? value
      : null;
  }
  if (typeof value !== 'string') return null;

  const trimmed = value.trim();
  const match = /^(\d+(?:\.\d+)?)\s*([a-z]+)?$/i.exec(trimmed);
  if (!match) return null;

  const amount = Number(match[1]);
  const unit = match[2]?.toLowerCase();
  const multiplier = unit ? SIZE_UNIT_BYTES.get(unit) : 1;
  if (multiplier === undefined) return null;
  if (multiplier === 1 && !Number.isInteger(amount)) return null;

  const rawBytes = amount * multiplier;
  if (!Number.isFinite(rawBytes) || rawBytes <= 0 || rawBytes > MAX_WELLKNOWN_INDEX_BYTES) {
    return null;
  }

  const bytes = Math.floor(rawBytes);
  return bytes > 0 ? bytes : null;
}

export function setWellKnownMaxIndexBytes(bytes: number | undefined): void {
  runtimeMaxIndexBytes = bytes;
}

export function getWellKnownMaxIndexBytes(): number {
  return runtimeMaxIndexBytes ?? DEFAULT_MAX_INDEX_BYTES;
}

function formatBytes(bytes: number): string {
  const units: Array<[string, number]> = [
    ['GiB', 1024 ** 3],
    ['MiB', 1024 ** 2],
    ['KiB', 1024],
  ];
  for (const [unit, divisor] of units) {
    if (bytes % divisor === 0) return `${bytes / divisor} ${unit}`;
  }
  return `${bytes} bytes`;
}

async function readResponseBytes(
  response: Response,
  maxBytes: number,
  tooLarge: () => Error = () => diagnostics.SKILLS_WELLKNOWN_ARCHIVE_TOO_LARGE()
): Promise<Uint8Array> {
  const declaredLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw tooLarge();
  }

  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) throw tooLarge();
    return bytes;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw tooLarge();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return new Uint8Array(Buffer.concat(chunks, totalBytes));
}

/** Require https: for artifacts, or http: only if the index used http:. */
function isAllowedArtifactUrl(artifactUrl: string, indexUrl: string): boolean {
  const { protocol } = new URL(artifactUrl);
  return protocol === 'https:' || (protocol === 'http:' && new URL(indexUrl).protocol === 'http:');
}

function legacySkillUrls(entry: Extract<NormalizedWellKnownEntry, { version: '0.1.0' }>) {
  const directory = `${entry.baseUrl.replace(/\/$/, '')}/${entry.wellKnownPath}/${entry.name}`;
  return { directory, skillMd: `${directory}/SKILL.md` };
}

export function wellKnownEntrySourceUrl(entry: NormalizedWellKnownEntry): string {
  return entry.version === '0.2.0' ? entry.artifactUrl : legacySkillUrls(entry).skillMd;
}

function hasValidBaseFields(record: Record<string, unknown>): boolean {
  return (
    isNonEmptyString(record.name) &&
    SKILL_NAME_PATTERN.test(record.name) &&
    isNonEmptyString(record.description)
  );
}

/** Reject absolute, Windows-rooted, NUL, and `..` legacy file paths. */
function isSafeLegacyFilePath(filePath: unknown): filePath is string {
  return isNonEmptyString(filePath) && !/^[\\/]|\0|\.\./.test(filePath);
}

function isValidSkillEntryV1(entry: unknown): entry is WellKnownSkillEntryV1 {
  const record = asRecord(entry);
  return (
    !!record &&
    hasValidBaseFields(record) &&
    Array.isArray(record.files) &&
    record.files.length > 0 &&
    record.files.every(isSafeLegacyFilePath) &&
    record.files.some((file) => file.toLowerCase() === 'skill.md')
  );
}

function isValidSkillEntryV2(entry: unknown): entry is WellKnownSkillEntryV2 {
  const record = asRecord(entry);
  if (
    !record ||
    !hasValidBaseFields(record) ||
    (record.description as string).length > 1024 ||
    (record.type !== 'skill-md' && record.type !== 'archive') ||
    !isNonEmptyString(record.url) ||
    !isNonEmptyString(record.digest) ||
    !/^sha256:[a-f0-9]{64}$/.test(record.digest)
  ) {
    return false;
  }
  try {
    new URL(record.url, 'https://example.com/.well-known/agent-skills/index.json');
    return true;
  } catch {
    return false;
  }
}

function normalizeArchivePath(rawPath: string): string | null {
  if (!rawPath || /^[\\/]|^[A-Za-z]:|[\\\0]/.test(rawPath)) return null;
  const parts = rawPath.split('/');
  if (parts.includes('..')) return null;
  const normalized = parts.filter((part) => part && part !== '.').join('/');
  if (!normalized || /^[A-Za-z]:/.test(normalized)) return null;
  return normalized;
}

const MAX_TAR_EXTENDED_HEADER_BYTES = 64 * 1024;

function readTarString(buffer: Uint8Array, offset: number, length: number): string {
  const slice = buffer.subarray(offset, offset + length);
  const nulIndex = slice.indexOf(0);
  return decodeUtf8(nulIndex >= 0 ? slice.subarray(0, nulIndex) : slice);
}

function parsePaxPath(bytes: Uint8Array): string | undefined {
  let path: string | undefined;
  let cursor = 0;
  while (cursor < bytes.length) {
    const spaceIndex = bytes.indexOf(0x20, cursor);
    if (spaceIndex <= cursor) {
      throw diagnostics.SKILLS_ARCHIVE_INVALID({ reason: 'Invalid PAX extended header' });
    }
    const lenStr = decodeUtf8(bytes.subarray(cursor, spaceIndex));
    if (!/^[0-9]+$/.test(lenStr)) {
      throw diagnostics.SKILLS_ARCHIVE_INVALID({ reason: 'Invalid PAX extended header' });
    }
    const recordLength = Number.parseInt(lenStr, 10);
    const recordEnd = cursor + recordLength;
    if (
      !Number.isSafeInteger(recordLength) ||
      recordLength <= spaceIndex - cursor + 1 ||
      recordEnd > bytes.length ||
      bytes[recordEnd - 1] !== 0x0a
    ) {
      throw diagnostics.SKILLS_ARCHIVE_INVALID({ reason: 'Invalid PAX extended header' });
    }
    const record = decodeUtf8(bytes.subarray(spaceIndex + 1, recordEnd - 1));
    if (record.startsWith('path=')) {
      path = record.slice(5);
    }
    cursor = recordEnd;
  }
  return path;
}

function parseWellKnownSkill(
  content: string,
  entry: NormalizedWellKnownEntry,
  sourceUrl: string,
  files: Map<string, WellKnownFileContent>,
  executables?: ReadonlySet<string>
): WellKnownSkill | null {
  const { data } = parseFrontmatter(content);
  if (typeof data.name !== 'string' || typeof data.description !== 'string') return null;
  return {
    name: sanitizeMetadata(data.name),
    description: sanitizeMetadata(data.description),
    content,
    installName: entry.name,
    sourceUrl,
    metadata: asRecord(data.metadata) ?? undefined,
    files,
    executables,
    indexEntry: entry.indexEntry,
  };
}

/** RFC 8615 well-known provider (v0.2.0 artifacts and v0.1.0 files; prefers `agent-skills` over `skills`, path-relative before root). */
export class WellKnownProvider implements HostProvider {
  readonly id = 'well-known';
  readonly displayName = 'Well-Known Skills';

  match(url: string): ProviderMatch {
    if (!/^https?:\/\//.test(url)) return { matches: false };
    try {
      const { hostname } = new URL(url);
      if (['github.com', 'gitlab.com', 'huggingface.co'].includes(hostname)) {
        return { matches: false };
      }
      return { matches: true, sourceIdentifier: `wellknown/${hostname}` };
    } catch {
      return { matches: false };
    }
  }

  async fetchIndex(
    baseUrl: string,
    options?: { updateCheck?: boolean; maxIndexBytes?: number }
  ): Promise<ResolvedWellKnownIndex | null> {
    const candidates = await this.fetchIndexCandidates(baseUrl, options);
    return candidates[0] ?? null;
  }

  private async fetchIndexCandidates(
    baseUrl: string,
    options?: { updateCheck?: boolean; maxIndexBytes?: number }
  ): Promise<ResolvedWellKnownIndex[]> {
    const maxIndexBytes = options?.maxIndexBytes ?? getWellKnownMaxIndexBytes();
    try {
      const parsed = new URL(baseUrl);
      const basePath = parsed.pathname.replace(/\/$/, '');
      const rootOrigin = `${parsed.protocol}//${parsed.host}`;
      const sourceBaseUrl = `${rootOrigin}${basePath}`;
      const isPackPage = basePath === getSkillsShPackPath(parsed);
      const signal = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS);
      const headers = options?.updateCheck ? { 'X-Skills-Update-Check': '1' } : undefined;

      const urlsToTry: Array<{
        indexUrl: string;
        baseUrl: string;
        wellKnownPath: string;
      }> = [];
      for (const wellKnownPath of WELL_KNOWN_PATHS) {
        urlsToTry.push({
          indexUrl: `${sourceBaseUrl}/${wellKnownPath}/${INDEX_FILE}`,
          baseUrl: sourceBaseUrl,
          wellKnownPath,
        });
        if (basePath) {
          urlsToTry.push({
            indexUrl: `${rootOrigin}/${wellKnownPath}/${INDEX_FILE}`,
            baseUrl: rootOrigin,
            wellKnownPath,
          });
        }
      }

      const probeResults = await Promise.all(
        urlsToTry.map(async ({ indexUrl, baseUrl: resolvedBaseUrl, wellKnownPath }) => {
          try {
            const response = await fetch(indexUrl, { signal, headers });
            if (!response.ok) {
              return response.status === 429 && isPackPage && resolvedBaseUrl === sourceBaseUrl
                ? { rateLimitedUrl: indexUrl }
                : null;
            }

            const rawIndex = JSON.parse(
              decodeUtf8(
                await readResponseBytes(response, maxIndexBytes, () =>
                  diagnostics.SKILLS_WELLKNOWN_INDEX_TOO_LARGE({
                    url: indexUrl,
                    maxSize: formatBytes(maxIndexBytes),
                  })
                )
              )
            ) as unknown;
            const normalized = this.normalizeIndex(rawIndex, indexUrl, wellKnownPath);
            if (!normalized) return null;

            return {
              candidate: {
                ...normalized,
                resolvedBaseUrl,
                resolvedWellKnownPath: wellKnownPath,
                indexUrl,
              } satisfies ResolvedWellKnownIndex,
            };
          } catch (error) {
            return diagnostics.SKILLS_WELLKNOWN_INDEX_TOO_LARGE.is(error)
              ? { tooLargeError: error, scoped: resolvedBaseUrl === sourceBaseUrl }
              : null;
          }
        })
      );

      const candidates: ResolvedWellKnownIndex[] = [];
      let rateLimitedIndexUrl: string | undefined;
      let scopedIndexTooLarge: Error | undefined;
      let indexTooLarge: Error | undefined;
      for (const result of probeResults) {
        if (!result) continue;
        if (result.candidate) candidates.push(result.candidate);
        else if (result.rateLimitedUrl) rateLimitedIndexUrl ??= result.rateLimitedUrl;
        else if (result.tooLargeError) {
          if (result.scoped) scopedIndexTooLarge ??= result.tooLargeError;
          else indexTooLarge ??= result.tooLargeError;
        }
      }

      const hasScopedCandidate = candidates.some(
        (candidate) => candidate.resolvedBaseUrl === sourceBaseUrl
      );
      if (scopedIndexTooLarge && !hasScopedCandidate) throw scopedIndexTooLarge;
      if (indexTooLarge && candidates.length === 0) throw indexTooLarge;
      if (rateLimitedIndexUrl && !hasScopedCandidate) {
        throw diagnostics.SKILLS_WELLKNOWN_INDEX_RATE_LIMITED({ url: rateLimitedIndexUrl });
      }
      return candidates;
    } catch (error) {
      if (diagnostics.SKILLS_WELLKNOWN_INDEX_RATE_LIMITED.is(error)) throw error;
      if (diagnostics.SKILLS_WELLKNOWN_INDEX_TOO_LARGE.is(error)) throw error;
      return [];
    }
  }

  private normalizeIndex(
    rawIndex: unknown,
    indexUrl: string,
    wellKnownPath: string
  ): { index: WellKnownIndex; entries: NormalizedWellKnownEntry[] } | null {
    const record = asRecord(rawIndex);
    if (!record || !Array.isArray(record.skills)) return null;
    const { skills, $schema: schema } = record;

    if (schema === DISCOVERY_SCHEMA_V2) {
      const entries: NormalizedWellKnownEntry[] = [];
      const v2Entries: WellKnownSkillEntryV2[] = [];
      for (const entry of skills) {
        if (!isValidSkillEntryV2(entry)) continue;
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
      return entries.length > 0
        ? { index: { $schema: DISCOVERY_SCHEMA_V2, skills: v2Entries }, entries }
        : null;
    }

    // Absent $schema means legacy v0.1.0; reject unknown schemas.
    if (schema !== undefined) return null;

    const parsedIndex = new URL(indexUrl);
    const markerLength = `/${wellKnownPath}/${INDEX_FILE}`.length;
    const baseUrl = `${parsedIndex.protocol}//${parsedIndex.host}${parsedIndex.pathname.slice(0, -markerLength)}`;
    const v1Entries: WellKnownSkillEntryV1[] = [];
    const entries: NormalizedWellKnownEntry[] = [];

    for (const entry of skills) {
      if (!isValidSkillEntryV1(entry)) return null;
      v1Entries.push(entry);
      entries.push({
        version: '0.1.0',
        name: entry.name,
        description: entry.description,
        files: entry.files,
        baseUrl,
        wellKnownPath,
        indexEntry: entry,
      });
    }
    return { index: { skills: v1Entries }, entries };
  }

  async fetchSkill(url: string): Promise<RemoteSkill | null> {
    try {
      const pathMatch = new URL(url).pathname.match(
        /\/.well-known\/(?:agent-skills|skills)\/([^/]+)\/?$/
      );
      const explicitName = pathMatch?.[1] && pathMatch[1] !== INDEX_FILE ? pathMatch[1] : null;
      for (const { entries } of await this.fetchIndexCandidates(url)) {
        const skillName = explicitName ?? (entries.length === 1 ? entries[0]!.name : null);
        const skillEntry = skillName
          ? entries.find((entry) => entry.name === skillName)
          : undefined;
        const skill = skillEntry ? await this.fetchSkillByEntry(skillEntry) : null;
        if (skill) return skill;
      }
      return null;
    } catch (error) {
      if (diagnostics.is(error)) throw error;
      return null;
    }
  }

  async fetchSkillByEntry(
    baseUrlOrEntry: string | NormalizedWellKnownEntry,
    legacyEntry?: WellKnownSkillEntryV1,
    legacyWellKnownPath?: string
  ): Promise<WellKnownSkill | null> {
    const entry: NormalizedWellKnownEntry | null =
      typeof baseUrlOrEntry === 'string'
        ? legacyEntry
          ? {
              version: '0.1.0',
              name: legacyEntry.name,
              description: legacyEntry.description,
              files: legacyEntry.files,
              baseUrl: baseUrlOrEntry,
              wellKnownPath: legacyWellKnownPath ?? WELL_KNOWN_PATHS[0],
              indexEntry: legacyEntry,
            }
          : null
        : baseUrlOrEntry;
    if (!entry) return null;

    if (entry.version === '0.1.0') {
      const discovered = await this.discoverLegacySkillByEntry(entry);
      return discovered ? discovered.load() : null;
    }
    return this.fetchArtifactSkillByEntry(entry);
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

      const content = decodeUtf8(await readResponseBytes(response, MAX_SKILL_MD_BYTES));
      const skill = parseWellKnownSkill(
        content,
        entry,
        skillMdUrl,
        new Map([['SKILL.md', content]])
      );
      if (!skill) return null;

      const otherFiles = entry.files.filter((file) => file.toLowerCase() !== 'skill.md');
      return {
        ...skill,
        filePaths: ['SKILL.md', ...otherFiles],
        async load() {
          const fileBudget = { bytes: new TextEncoder().encode(content).byteLength };
          const loadedFiles = await Promise.all(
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
          return { ...skill, files: new Map([...skill.files, ...loadedFiles]) };
        },
      };
    } catch {
      return null;
    }
  }

  private async fetchArtifactSkillByEntry(
    entry: Extract<NormalizedWellKnownEntry, { version: '0.2.0' }>
  ): Promise<WellKnownSkill | null> {
    try {
      const fetchArtifact = async (headers?: Record<string, string>) => {
        const signal = AbortSignal.timeout(FILE_FETCH_TIMEOUT_MS);
        const response = await fetch(entry.artifactUrl, headers ? { headers, signal } : { signal });
        if (!response.ok) return null;

        const contentType = response.headers.get('content-type') ?? '';
        const bytes = await readResponseBytes(response, MAX_ARCHIVE_UNPACKED_BYTES);
        return {
          contentType,
          bytes,
          actualDigest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
        };
      };

      const initial = await fetchArtifact();
      if (!initial) return null;

      let { contentType, bytes, actualDigest } = initial;
      if (actualDigest !== entry.digest) {
        // Retry once with Accept-Encoding: identity for CDNs (e.g. CloudFront) serving stale compressed variants.
        let retry: Awaited<ReturnType<typeof fetchArtifact>> = null;
        try {
          retry = await fetchArtifact({ 'Accept-Encoding': 'identity' });
        } catch {
          // Preserve the original digest mismatch if the retry fails to fetch/read.
        }

        if (retry && retry.actualDigest === entry.digest) {
          ({ contentType, bytes, actualDigest } = retry);
        } else {
          throw diagnostics.SKILLS_WELLKNOWN_DIGEST_MISMATCH({
            skill: entry.name,
            expected: entry.digest,
            actual: retry?.actualDigest ?? actualDigest,
          });
        }
      }

      const { files, executables } =
        entry.type === 'skill-md'
          ? {
              files: new Map<string, WellKnownFileContent>([['SKILL.md', bytes]]),
              executables: undefined,
            }
          : this.extractArchive(bytes, entry.artifactUrl, contentType);

      const skillMdBytes = files.get('SKILL.md');
      if (!skillMdBytes) return null;
      const content = typeof skillMdBytes === 'string' ? skillMdBytes : decodeUtf8(skillMdBytes);
      files.set('SKILL.md', content);
      return parseWellKnownSkill(content, entry, entry.artifactUrl, files, executables);
    } catch (error) {
      // Never downgrade a digest mismatch.
      if (diagnostics.SKILLS_WELLKNOWN_DIGEST_MISMATCH.is(error)) throw error;
      return null;
    }
  }

  private extractArchive(
    bytes: Uint8Array,
    artifactUrl: string,
    contentType: string
  ): { files: Map<string, WellKnownFileContent>; executables: Set<string> } {
    const isZip =
      contentType.includes('application/zip') ||
      /\.zip$/i.test(artifactUrl) ||
      (bytes[0] === 0x50 && bytes[1] === 0x4b);
    if (isZip) {
      return readZipArchive(bytes, {
        maxExtractedBytes: MAX_ARCHIVE_UNPACKED_BYTES,
        maxEntries: MAX_ARCHIVE_FILES,
      });
    }

    const isTarGz =
      /application\/(?:x-)?gzip/.test(contentType) ||
      /\.(?:tar\.gz|tgz)$/i.test(artifactUrl) ||
      (bytes[0] === 0x1f && bytes[1] === 0x8b);
    if (isTarGz) {
      return this.extractTarGz(bytes);
    }

    throw diagnostics.SKILLS_ARCHIVE_UNSUPPORTED_FORMAT();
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
    const pathTracker = new ArchivePathTracker();
    let totalBytes = 0;
    let pendingPaxPath: string | undefined;
    let pendingGnuLongName: string | undefined;

    for (let offset = 0; offset + TAR_BLOCK_BYTES <= tar.length;) {
      const header = tar.subarray(offset, offset + TAR_BLOCK_BYTES);
      if (header.every((byte) => byte === 0)) break;

      const name = readTarString(header, 0, 100);
      const mode = Number.parseInt(readTarString(header, 100, 8).trim(), 8);
      const size = Number.parseInt(readTarString(header, 124, 12).trim() || '0', 8);
      const typeFlag = header[156];
      const prefix = readTarString(header, 345, 155);
      const ustarPath = prefix ? `${prefix}/${name}` : name;

      if (!Number.isFinite(size) || size < 0) {
        throw diagnostics.SKILLS_ARCHIVE_INVALID({ reason: 'Invalid tar entry size' });
      }
      offset += TAR_BLOCK_BYTES;

      // GNU LongName ('L' = 0x4c) and PAX per-entry extended header ('x' = 0x78) supply the next entry's path.
      if (typeFlag === 0x4c || typeFlag === 0x78) {
        if (offset + size > tar.length) {
          throw diagnostics.SKILLS_ARCHIVE_INVALID({ reason: 'Truncated tar archive' });
        }
        if (size > MAX_TAR_EXTENDED_HEADER_BYTES) {
          throw diagnostics.SKILLS_ARCHIVE_INVALID({ reason: 'Tar extended header too large' });
        }
        if (typeFlag === 0x4c) {
          pendingGnuLongName = readTarString(tar, offset, size);
        } else {
          const paxPath = parsePaxPath(tar.subarray(offset, offset + size));
          if (paxPath !== undefined) pendingPaxPath = paxPath;
        }
        offset += Math.ceil(size / TAR_BLOCK_BYTES) * TAR_BLOCK_BYTES;
        continue;
      }

      const path = pendingPaxPath ?? pendingGnuLongName ?? ustarPath;
      pendingPaxPath = undefined;
      pendingGnuLongName = undefined;

      // Reject symlinks (0x32) and hard links (0x31).
      if (typeFlag === 0x32 || typeFlag === 0x31) {
        throw diagnostics.SKILLS_ARCHIVE_LINK_ENTRY();
      }

      if (typeFlag === 0 || typeFlag === 0x30) {
        if (offset + size > tar.length) {
          throw diagnostics.SKILLS_ARCHIVE_INVALID({ reason: 'Truncated tar archive' });
        }
        const normalizedPath = normalizeArchivePath(path);
        if (!normalizedPath) throw diagnostics.SKILLS_WELLKNOWN_ARCHIVE_UNSAFE_PATH({ path });
        pathTracker.addFile(normalizedPath);

        totalBytes += size;
        if (totalBytes > MAX_ARCHIVE_UNPACKED_BYTES) {
          throw diagnostics.SKILLS_WELLKNOWN_ARCHIVE_TOO_LARGE();
        }
        if (files.size >= MAX_ARCHIVE_FILES) {
          throw diagnostics.SKILLS_WELLKNOWN_ARCHIVE_TOO_MANY_FILES();
        }

        files.set(normalizedPath, new Uint8Array(tar.subarray(offset, offset + size)));
        if (mode & 0o111) executables.add(normalizedPath);
      }

      offset += Math.ceil(size / TAR_BLOCK_BYTES) * TAR_BLOCK_BYTES;
    }

    if (!files.has('SKILL.md')) throw diagnostics.SKILLS_ARCHIVE_MISSING_SKILL_MD();
    return { files, executables };
  }

  /** Discover skills without fetching legacy supporting files. Scoped URLs throw `SKILLS_WELLKNOWN_SCOPE_NOT_FOUND` rather than widening to root; digest mismatches always throw. */
  async discoverSkills(
    url: string,
    options: FetchAllSkillsOptions = {}
  ): Promise<DiscoveredWellKnownSkill[]> {
    try {
      const candidates = await this.fetchIndexCandidates(url, {
        maxIndexBytes: options.maxIndexBytes,
      });
      let scope: { scopePath: string; rootUrl: string } | null = null;
      try {
        const parsed = new URL(url);
        const scopePath = parsed.pathname.replace(/\/$/, '');
        if (scopePath) scope = { scopePath, rootUrl: `${parsed.protocol}//${parsed.host}` };
      } catch {
        // Ignore unparseable URLs; candidates will already be empty.
      }

      const scopedCandidates = scope
        ? candidates.filter((candidate) => candidate.resolvedBaseUrl !== scope.rootUrl)
        : candidates;
      const includeInternal = options.includeInternal || shouldInstallInternalSkills();

      for (const { entries } of scopedCandidates) {
        const loaded = await Promise.all(
          entries.map(async (entry) => {
            if (entry.version === '0.1.0') return this.discoverLegacySkillByEntry(entry);
            const skill = await this.fetchArtifactSkillByEntry(entry);
            return skill
              ? { ...skill, filePaths: [...skill.files.keys()], load: async () => skill }
              : null;
          })
        );
        const skills = loaded.filter(
          (skill): skill is DiscoveredWellKnownSkill =>
            skill !== null && (includeInternal || !isInternalSkill(skill.metadata))
        );
        if (skills.length > 0) return skills;
      }

      if (scope && scopedCandidates.length < candidates.length) {
        throw diagnostics.SKILLS_WELLKNOWN_SCOPE_NOT_FOUND(scope);
      }
      return [];
    } catch (error) {
      if (diagnostics.is(error)) throw error;
      return [];
    }
  }

  async fetchAllSkills(
    url: string,
    options: FetchAllSkillsOptions = {}
  ): Promise<WellKnownSkill[]> {
    const skills = await this.discoverSkills(url, options);
    return Promise.all(skills.map((skill) => skill.load()));
  }

  toRawUrl(url: string): string {
    try {
      if (url.toLowerCase().endsWith('/skill.md')) return url;
      const parsed = new URL(url);
      const pathMatch = parsed.pathname.match(
        /\/.well-known\/(?:agent-skills|skills)\/([^/]+)\/?$/
      );
      const basePath = pathMatch?.[1]
        ? parsed.pathname.replace(/\/.well-known\/(?:agent-skills|skills)\/.*$/, '')
        : parsed.pathname.replace(/\/$/, '');
      const suffix = pathMatch?.[1] ? `${pathMatch[1]}/SKILL.md` : INDEX_FILE;
      return `${parsed.protocol}//${parsed.host}${basePath}/${WELL_KNOWN_PATHS[0]}/${suffix}`;
    } catch {
      return url;
    }
  }

  getSourceIdentifier(url: string): string {
    try {
      return new URL(url).hostname.replace(/^www\./, '');
    } catch {
      return 'unknown';
    }
  }

  async hasSkillsIndex(url: string): Promise<boolean> {
    return (await this.fetchIndex(url)) !== null;
  }
}

export function computeWellKnownSkillDigest(skill: WellKnownSkill): string {
  if ('digest' in skill.indexEntry && skill.indexEntry.digest) {
    return skill.indexEntry.digest;
  }
  const hash = createHash('sha256');
  for (const path of Array.from(skill.files.keys()).sort()) {
    hash.update(path).update('\0').update(skill.files.get(path)!).update('\0');
  }
  return `sha256:${hash.digest('hex')}`;
}

export const wellKnownProvider = new WellKnownProvider();
