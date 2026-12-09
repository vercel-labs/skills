import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { readZipArchive } from './archive.ts';
import { getSkillsShPackPath } from './skills-sh.ts';
import { diagnostics as D } from '../diagnostics.ts';
import { parseFrontmatter } from '../skills/frontmatter.ts';
import { sanitizeMetadata } from '../skills/sanitize.ts';
import { isInternalSkill, shouldInstallInternalSkills } from '../skills/discovery.ts';

const SCHEMA_V2 = 'https://schemas.agentskills.io/discovery/0.2.0/schema.json';
const WK_PATHS = ['.well-known/agent-skills', '.well-known/skills'] as const;
const MAX_UNPACKED = 50 * 1024 * 1024;
const MAX_FILES = 1000;
const MAX_TAR = MAX_UNPACKED + (MAX_FILES + 4) * 512;
const SKILL_NAME_RE = /^(?!.*--)[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const isStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const get = (url: string, ms: number, init?: RequestInit) =>
  fetch(url, { ...init, signal: AbortSignal.timeout(ms) });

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
export interface WellKnownIndexV1 {
  skills: WellKnownSkillEntryV1[];
}
export interface WellKnownSkillEntryV1 {
  name: string;
  description: string;
  files: string[];
}
export interface WellKnownIndexV2 {
  $schema: typeof SCHEMA_V2;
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
}
type ResolvedIndex = {
  index: WellKnownIndex;
  entries: NormalizedWellKnownEntry[];
  resolvedBaseUrl: string;
  resolvedWellKnownPath: string;
  indexUrl: string;
};

async function readBytes(res: Response, max: number): Promise<Uint8Array> {
  const len = Number(res.headers.get('content-length'));
  if (Number.isFinite(len) && len > max) throw D.SKILLS_WELLKNOWN_ARCHIVE_TOO_LARGE();
  if (!res.body) {
    const b = new Uint8Array(await res.arrayBuffer());
    if (b.byteLength > max) throw D.SKILLS_WELLKNOWN_ARCHIVE_TOO_LARGE();
    return b;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((total += value.byteLength) > max) {
        await reader.cancel().catch(() => {});
        throw D.SKILLS_WELLKNOWN_ARCHIVE_TOO_LARGE();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return new Uint8Array(Buffer.concat(chunks, total));
}

const legacyUrls = (e: Extract<NormalizedWellKnownEntry, { version: '0.1.0' }>) => {
  const dir = `${e.baseUrl.replace(/\/$/, '')}/${e.wellKnownPath}/${e.name}`;
  return { dir, md: `${dir}/SKILL.md` };
};
export function wellKnownEntrySourceUrl(entry: NormalizedWellKnownEntry): string {
  return entry.version === '0.2.0' ? entry.artifactUrl : legacyUrls(entry).md;
}

const asObj = (e: unknown) => (e && typeof e === 'object' ? (e as Record<string, unknown>) : null);
const hasBase = (r: Record<string, unknown>) =>
  isStr(r.name) && SKILL_NAME_RE.test(r.name) && isStr(r.description);
const isSafeLegacy = (p: unknown): p is string => isStr(p) && !/^[\\/]|\0|\.\./.test(p);

const isValidV1 = (e: unknown): e is WellKnownSkillEntryV1 => {
  const r = asObj(e);
  return (
    !!r &&
    hasBase(r) &&
    Array.isArray(r.files) &&
    r.files.length > 0 &&
    r.files.every(isSafeLegacy) &&
    r.files.some((f) => f.toLowerCase() === 'skill.md')
  );
};

const isValidV2 = (e: unknown): e is WellKnownSkillEntryV2 => {
  const r = asObj(e);
  if (
    !r ||
    !hasBase(r) ||
    (r.description as string).length > 1024 ||
    (r.type !== 'skill-md' && r.type !== 'archive') ||
    !isStr(r.url) ||
    !isStr(r.digest) ||
    !/^sha256:[a-f0-9]{64}$/.test(r.digest)
  )
    return false;
  try {
    new URL(r.url, 'https://example.com/.well-known/agent-skills/index.json');
    return true;
  } catch {
    return false;
  }
};

function normTarPath(raw: string): string | null {
  if (!raw || /^[\\/]|^[A-Za-z]:|[\\\0]/.test(raw)) return null;
  const parts = raw.split('/');
  const n = parts.includes('..') ? [] : parts.filter((p) => p && p !== '.');
  return n.length ? n.join('/') : null;
}

const tarStr = (b: Uint8Array, o: number, len: number) => {
  const s = b.subarray(o, o + len);
  const nul = s.indexOf(0);
  return dec(nul >= 0 ? s.subarray(0, nul) : s);
};

function parseSkill(
  content: string,
  entry: NormalizedWellKnownEntry,
  sourceUrl: string,
  files: Map<string, WellKnownFileContent>,
  executables?: ReadonlySet<string>
): WellKnownSkill | null {
  const { data } = parseFrontmatter(content);
  if (typeof data.name !== 'string' || typeof data.description !== 'string') return null;
  const metadata = asObj(data.metadata) ?? undefined;
  return {
    name: sanitizeMetadata(data.name),
    description: sanitizeMetadata(data.description),
    content,
    installName: entry.name,
    sourceUrl,
    metadata,
    files,
    executables,
    indexEntry: entry.indexEntry,
  };
}

export class WellKnownProvider implements HostProvider {
  readonly id = 'well-known';
  readonly displayName = 'Well-Known Skills';

  match(url: string): ProviderMatch {
    if (!/^https?:\/\//.test(url)) return { matches: false };
    try {
      const { hostname } = new URL(url);
      return ['github.com', 'gitlab.com', 'huggingface.co'].includes(hostname)
        ? { matches: false }
        : { matches: true, sourceIdentifier: `wellknown/${hostname}` };
    } catch {
      return { matches: false };
    }
  }

  async fetchIndex(
    baseUrl: string,
    options?: { updateCheck?: boolean }
  ): Promise<ResolvedIndex | null> {
    return (await this.fetchIndexCandidates(baseUrl, options))[0] ?? null;
  }

  private async fetchIndexCandidates(
    baseUrl: string,
    options?: { updateCheck?: boolean }
  ): Promise<ResolvedIndex[]> {
    try {
      const parsed = new URL(baseUrl);
      const basePath = parsed.pathname.replace(/\/$/, '');
      const origin = `${parsed.protocol}//${parsed.host}`;
      const srcBase = `${origin}${basePath}`;
      const isPack = basePath === getSkillsShPackPath(parsed);
      const signal = AbortSignal.timeout(10_000);
      const headers = options?.updateCheck ? { 'X-Skills-Update-Check': '1' } : undefined;
      const candidates: ResolvedIndex[] = [];
      let rateLimitedUrl: string | undefined;

      for (const wp of WK_PATHS) {
        for (const base of basePath ? [srcBase, origin] : [srcBase]) {
          const indexUrl = `${base}/${wp}/index.json`;
          try {
            const res = await fetch(indexUrl, { signal, headers });
            if (!res.ok) {
              if (res.status === 429 && isPack && base === srcBase) rateLimitedUrl ??= indexUrl;
              continue;
            }
            const norm = this.normalizeIndex(
              JSON.parse(dec(await readBytes(res, 1024 * 1024))),
              indexUrl,
              wp
            );
            if (norm)
              candidates.push({
                ...norm,
                resolvedBaseUrl: base,
                resolvedWellKnownPath: wp,
                indexUrl,
              });
          } catch {}
        }
      }
      if (rateLimitedUrl && !candidates.some((c) => c.resolvedBaseUrl === srcBase))
        throw D.SKILLS_WELLKNOWN_INDEX_RATE_LIMITED({ url: rateLimitedUrl });
      return candidates;
    } catch (error) {
      if (D.SKILLS_WELLKNOWN_INDEX_RATE_LIMITED.is(error)) throw error;
      return [];
    }
  }

  private normalizeIndex(raw: unknown, indexUrl: string, wp: string) {
    const obj = asObj(raw);
    if (!obj || !Array.isArray(obj.skills)) return null;
    const { skills, $schema } = obj;

    if ($schema === SCHEMA_V2) {
      const idxProto = new URL(indexUrl).protocol;
      const entries: NormalizedWellKnownEntry[] = [];
      const v2: WellKnownSkillEntryV2[] = [];
      for (const e of skills) {
        if (!isValidV2(e)) continue;
        const u = new URL(e.url, indexUrl);
        if (u.protocol !== 'https:' && !(u.protocol === 'http:' && idxProto === 'http:')) continue;
        entries.push({ version: '0.2.0', ...e, artifactUrl: u.toString(), indexEntry: e });
        v2.push(e);
      }
      return entries.length
        ? { index: { $schema: SCHEMA_V2, skills: v2 } as WellKnownIndex, entries }
        : null;
    }

    if ($schema !== undefined) return null;
    const u = new URL(indexUrl);
    const baseUrl = `${u.protocol}//${u.host}${u.pathname.slice(0, -(wp.length + 12))}`;
    const v1: WellKnownSkillEntryV1[] = [];
    const entries: NormalizedWellKnownEntry[] = [];
    for (const e of skills) {
      if (!isValidV1(e)) return null;
      v1.push(e);
      entries.push({ version: '0.1.0', ...e, baseUrl, wellKnownPath: wp, indexEntry: e });
    }
    return { index: { skills: v1 } as WellKnownIndex, entries };
  }

  async fetchSkill(url: string): Promise<RemoteSkill | null> {
    try {
      const m = new URL(url).pathname.match(/\/.well-known\/(?:agent-skills|skills)\/([^/]+)\/?$/);
      const explicit = m?.[1] && m[1] !== 'index.json' ? m[1] : null;
      for (const { entries } of await this.fetchIndexCandidates(url)) {
        const name = explicit ?? (entries.length === 1 ? entries[0]!.name : null);
        const entry = name ? entries.find((s) => s.name === name) : undefined;
        const skill = entry ? await this.fetchSkillByEntry(entry) : null;
        if (skill) return skill;
      }
      return null;
    } catch (error) {
      if (D.is(error)) throw error;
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
              ...legacyEntry,
              baseUrl: baseUrlOrEntry,
              wellKnownPath: legacyWellKnownPath ?? WK_PATHS[0],
              indexEntry: legacyEntry,
            }
          : null
        : baseUrlOrEntry;
    if (!entry) return null;
    return entry.version === '0.1.0'
      ? ((await this.discoverLegacy(entry))?.load() ?? null)
      : this.fetchArtifact(entry);
  }

  private async discoverLegacy(
    entry: Extract<NormalizedWellKnownEntry, { version: '0.1.0' }>
  ): Promise<DiscoveredWellKnownSkill | null> {
    try {
      const { dir, md } = legacyUrls(entry);
      const res = await get(md, 30_000);
      if (!res.ok) return null;
      const content = dec(await readBytes(res, 2 * 1024 * 1024));
      const skill = parseSkill(content, entry, md, new Map([['SKILL.md', content]]));
      if (!skill) return null;
      const other = entry.files.filter((f) => f.toLowerCase() !== 'skill.md');

      return {
        ...skill,
        filePaths: ['SKILL.md', ...other],
        async load() {
          const budget = { bytes: new TextEncoder().encode(content).byteLength };
          const pairs = await Promise.all(
            other.map(async (fp) => {
              let status: number | undefined;
              try {
                const fr = await get(`${dir}/${fp}`, 30_000);
                if (fr.ok) {
                  const bytes = await readBytes(fr, MAX_UNPACKED - budget.bytes);
                  budget.bytes += bytes.byteLength;
                  return [fp, bytes] as const;
                }
                status = fr.status;
              } catch {}
              throw D.SKILLS_WELLKNOWN_FILE_FETCH_FAILED({
                skill: sanitizeMetadata(entry.name),
                path: sanitizeMetadata(fp),
                status,
              });
            })
          );
          return { ...skill, files: new Map([...skill.files, ...pairs]) };
        },
      };
    } catch {
      return null;
    }
  }

  private async fetchArtifact(entry: Extract<NormalizedWellKnownEntry, { version: '0.2.0' }>) {
    try {
      const res = await get(entry.artifactUrl, 30_000);
      if (!res.ok) return null;
      const bytes = await readBytes(res, MAX_UNPACKED);
      const actual = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
      if (actual !== entry.digest)
        throw D.SKILLS_WELLKNOWN_DIGEST_MISMATCH({
          skill: entry.name,
          expected: entry.digest,
          actual,
        });
      const ct = res.headers.get('content-type') ?? '';
      const url = entry.artifactUrl;
      const { files, executables } =
        entry.type === 'skill-md'
          ? {
              files: new Map<string, WellKnownFileContent>([['SKILL.md', bytes]]),
              executables: undefined,
            }
          : /application\/zip/.test(ct) ||
              /\.zip$/i.test(url) ||
              (bytes[0] === 0x50 && bytes[1] === 0x4b)
            ? readZipArchive(bytes, { maxExtractedBytes: MAX_UNPACKED, maxEntries: MAX_FILES })
            : /application\/(?:x-)?gzip/.test(ct) ||
                /\.(?:tar\.gz|tgz)$/i.test(url) ||
                (bytes[0] === 0x1f && bytes[1] === 0x8b)
              ? this.extractTarGz(bytes)
              : (() => {
                  throw D.SKILLS_ARCHIVE_UNSUPPORTED_FORMAT();
                })();
      const md = files.get('SKILL.md');
      if (!md) return null;
      const content = typeof md === 'string' ? md : dec(md);
      files.set('SKILL.md', content);
      return parseSkill(content, entry, url, files, executables);
    } catch (error) {
      if (D.SKILLS_WELLKNOWN_DIGEST_MISMATCH.is(error)) throw error;
      return null;
    }
  }

  private extractTarGz(bytes: Uint8Array) {
    let tar: Buffer;
    try {
      tar = gunzipSync(Buffer.from(bytes), { maxOutputLength: MAX_TAR });
    } catch (err) {
      if (
        err instanceof RangeError ||
        (err as NodeJS.ErrnoException)?.code === 'ERR_BUFFER_TOO_LARGE'
      )
        throw D.SKILLS_WELLKNOWN_ARCHIVE_TOO_LARGE();
      throw err;
    }
    const files = new Map<string, WellKnownFileContent>();
    const executables = new Set<string>();
    let total = 0;
    for (let o = 0; o + 512 <= tar.length;) {
      const h = tar.subarray(o, o + 512);
      if (h.every((b) => b === 0)) break;
      const mode = Number.parseInt(tarStr(h, 100, 8).trim(), 8);
      const size = Number.parseInt(tarStr(h, 124, 12).trim() || '0', 8);
      const flag = h[156];
      const pfx = tarStr(h, 345, 155);
      const path = pfx ? `${pfx}/${tarStr(h, 0, 100)}` : tarStr(h, 0, 100);
      if (!Number.isFinite(size) || size < 0)
        throw D.SKILLS_ARCHIVE_INVALID({ reason: 'Invalid tar entry size' });
      o += 512;
      if (flag === 0x32 || flag === 0x31) throw D.SKILLS_ARCHIVE_LINK_ENTRY();
      if (flag === 0 || flag === 0x30) {
        if (o + size > tar.length)
          throw D.SKILLS_ARCHIVE_INVALID({ reason: 'Truncated tar archive' });
        const norm = normTarPath(path);
        if (!norm) throw D.SKILLS_WELLKNOWN_ARCHIVE_UNSAFE_PATH({ path });
        if ((total += size) > MAX_UNPACKED) throw D.SKILLS_WELLKNOWN_ARCHIVE_TOO_LARGE();
        if (files.size >= MAX_FILES) throw D.SKILLS_WELLKNOWN_ARCHIVE_TOO_MANY_FILES();
        files.set(norm, new Uint8Array(tar.subarray(o, o + size)));
        if (mode & 0o111) executables.add(norm);
        else executables.delete(norm);
      }
      o += Math.ceil(size / 512) * 512;
    }
    if (!files.has('SKILL.md')) throw D.SKILLS_ARCHIVE_MISSING_SKILL_MD();
    return { files, executables };
  }

  async discoverSkills(
    url: string,
    options: FetchAllSkillsOptions = {}
  ): Promise<DiscoveredWellKnownSkill[]> {
    try {
      const candidates = await this.fetchIndexCandidates(url);
      let scope: { scopePath: string; rootUrl: string } | null = null;
      try {
        const u = new URL(url);
        const scopePath = u.pathname.replace(/\/$/, '');
        if (scopePath) scope = { scopePath, rootUrl: `${u.protocol}//${u.host}` };
      } catch {}
      const scoped = scope
        ? candidates.filter((c) => c.resolvedBaseUrl !== scope.rootUrl)
        : candidates;
      const incInt = options.includeInternal || shouldInstallInternalSkills();
      for (const { entries } of scoped) {
        const loaded = await Promise.all(
          entries.map(async (e) => {
            if (e.version === '0.1.0') return this.discoverLegacy(e);
            const s = await this.fetchArtifact(e);
            return s ? { ...s, filePaths: [...s.files.keys()], load: async () => s } : null;
          })
        );
        const skills = loaded.filter(
          (s): s is DiscoveredWellKnownSkill =>
            s !== null && (incInt || !isInternalSkill(s.metadata))
        );
        if (skills.length) return skills;
      }
      if (scope && scoped.length < candidates.length)
        throw D.SKILLS_WELLKNOWN_SCOPE_NOT_FOUND(scope);
      return [];
    } catch (error) {
      if (D.is(error)) throw error;
      return [];
    }
  }

  async fetchAllSkills(
    url: string,
    options: FetchAllSkillsOptions = {}
  ): Promise<WellKnownSkill[]> {
    return Promise.all((await this.discoverSkills(url, options)).map((s) => s.load()));
  }

  toRawUrl(url: string): string {
    try {
      if (url.toLowerCase().endsWith('/skill.md')) return url;
      const u = new URL(url);
      const m = u.pathname.match(/\/.well-known\/(?:agent-skills|skills)\/([^/]+)\/?$/);
      const base = m?.[1]
        ? u.pathname.replace(/\/.well-known\/(?:agent-skills|skills)\/.*$/, '')
        : u.pathname.replace(/\/$/, '');
      return `${u.protocol}//${u.host}${base}/${WK_PATHS[0]}/${m?.[1] ? `${m[1]}/SKILL.md` : 'index.json'}`;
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
  if ('digest' in skill.indexEntry && skill.indexEntry.digest) return skill.indexEntry.digest;
  const hash = createHash('sha256');
  for (const path of Array.from(skill.files.keys()).sort())
    hash.update(path).update('\0').update(skill.files.get(path)!).update('\0');
  return `sha256:${hash.digest('hex')}`;
}

export const wellKnownProvider = new WellKnownProvider();
