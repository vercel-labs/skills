import { createWriteStream, type Stats } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, normalize, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type * as Tar from 'tar';
import type { Diagnostic } from 'nostics';
import { readZipArchive } from './archive.ts';
import { diagnostics, rejectedArchiveDiagnostics } from '../diagnostics.ts';
import { parseFrontmatterAsync } from '../skills/frontmatter-fast.ts';

const DEFAULT_DOWNLOAD_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_EXTRACT_MAX_BYTES = 25 * 1024 * 1024;
const DEFAULT_EXTRACT_MAX_FILES = 1000;
const FETCH_TIMEOUT_MS = 30_000;

interface DownloadLimits {
  downloadMaxBytes: number;
  extractMaxBytes: number;
  extractMaxFiles: number;
}

interface ExtractState {
  bytes: number;
  entries: number;
}

export interface DownloadedSource {
  rootDir: string;
  tempDir: string;
  kind: 'skill-md' | 'archive';
}

export interface DownloadSourceOptions {
  downloadMaxBytes?: number;
  extractMaxBytes?: number;
  extractMaxFiles?: number;
}

function positiveIntegerOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : fallback;
}

function getPositiveIntegerEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function getDownloadLimits(options: DownloadSourceOptions): DownloadLimits {
  return {
    downloadMaxBytes: getPositiveIntegerEnv(
      'SKILLS_DOWNLOAD_MAX_BYTES',
      positiveIntegerOr(options.downloadMaxBytes, DEFAULT_DOWNLOAD_MAX_BYTES)
    ),
    extractMaxBytes: getPositiveIntegerEnv(
      'SKILLS_EXTRACT_MAX_BYTES',
      positiveIntegerOr(options.extractMaxBytes, DEFAULT_EXTRACT_MAX_BYTES)
    ),
    extractMaxFiles: getPositiveIntegerEnv(
      'SKILLS_EXTRACT_MAX_FILES',
      positiveIntegerOr(options.extractMaxFiles, DEFAULT_EXTRACT_MAX_FILES)
    ),
  };
}

function isPathSafe(basePath: string, targetPath: string): boolean {
  const normalizedBase = normalize(resolve(basePath));
  const normalizedTarget = normalize(resolve(targetPath));
  return normalizedTarget.startsWith(normalizedBase + sep) || normalizedTarget === normalizedBase;
}

function validateArchivePath(path: string): string | null {
  const normalized = path.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized || normalized.endsWith('/')) return normalized;
  if (normalized.startsWith('/') || /^[a-zA-Z]:\//.test(normalized)) return null;
  if (normalized.split('/').includes('..')) return null;
  return normalized;
}

/** A readable archive whose contents are refused, as opposed to one that is not an archive at all. */
function isRejectedArchive(error: unknown): error is Diagnostic {
  return rejectedArchiveDiagnostics.is(error);
}

function incrementEntry(state: ExtractState, size: number, limits: DownloadLimits): void {
  state.entries += 1;
  if (state.entries > limits.extractMaxFiles) {
    throw diagnostics.SKILLS_ARCHIVE_TOO_MANY_FILES({
      count: state.entries,
      max: limits.extractMaxFiles,
      overrideEnv: 'SKILLS_EXTRACT_MAX_FILES',
    });
  }

  state.bytes += size;
  if (state.bytes > limits.extractMaxBytes) {
    throw diagnostics.SKILLS_ARCHIVE_TOO_LARGE({
      maxBytes: limits.extractMaxBytes,
      overrideEnv: 'SKILLS_EXTRACT_MAX_BYTES',
    });
  }
}

async function downloadToFile(
  url: string,
  targetFile: string,
  limits: DownloadLimits
): Promise<void> {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    redirect: 'follow',
  });

  if (!response.ok) {
    throw diagnostics.SKILLS_DOWNLOAD_HTTP_ERROR({ status: response.status });
  }

  const contentLength = response.headers.get('content-length');
  if (contentLength) {
    const parsed = Number.parseInt(contentLength, 10);
    if (Number.isFinite(parsed) && parsed > limits.downloadMaxBytes) {
      throw diagnostics.SKILLS_DOWNLOAD_TOO_LARGE({ maxBytes: limits.downloadMaxBytes });
    }
  }

  if (!response.body) {
    throw diagnostics.SKILLS_DOWNLOAD_NO_BODY();
  }

  let downloaded = 0;
  const limitStream = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      downloaded += chunk.byteLength;
      if (downloaded > limits.downloadMaxBytes) {
        throw diagnostics.SKILLS_DOWNLOAD_TOO_LARGE({ maxBytes: limits.downloadMaxBytes });
      }
      controller.enqueue(chunk);
    },
  });

  await pipeline(response.body.pipeThrough(limitStream), createWriteStream(targetFile));
}

async function isValidSkillMarkdown(filePath: string): Promise<boolean> {
  try {
    const content = await readFile(filePath, 'utf-8');
    const { data } = await parseFrontmatterAsync(content);
    return typeof data.name === 'string' && typeof data.description === 'string';
  } catch {
    return false;
  }
}

async function extractZip(
  filePath: string,
  extractDir: string,
  limits: DownloadLimits
): Promise<void> {
  const { files, executables } = readZipArchive(await readFile(filePath), {
    maxExtractedBytes: limits.extractMaxBytes,
    maxEntries: limits.extractMaxFiles,
  });

  const entries: Array<{ path: string; targetPath: string; contents: Uint8Array }> = [];
  const parentDirs = new Set<string>();
  for (const [path, contents] of files) {
    const targetPath = join(extractDir, path);
    if (!isPathSafe(extractDir, targetPath)) {
      throw diagnostics.SKILLS_ARCHIVE_UNSAFE_PATH({ path });
    }
    parentDirs.add(dirname(targetPath));
    entries.push({ path, targetPath, contents });
  }

  await Promise.all([...parentDirs].map((dir) => mkdir(dir, { recursive: true })));
  await Promise.all(
    entries.map(({ path, targetPath, contents }) =>
      writeFile(targetPath, contents, { mode: executables.has(path) ? 0o755 : undefined })
    )
  );
}

function getTarEntryType(entry: Tar.ReadEntry | Stats, ReadEntry: typeof Tar.ReadEntry): string {
  if (entry instanceof ReadEntry) {
    return entry.type;
  }
  if (entry.isFile()) return 'File';
  if (entry.isDirectory()) return 'Directory';
  return '';
}

function isTarEntryFile(entry: Tar.ReadEntry | Stats, ReadEntry: typeof Tar.ReadEntry): boolean {
  const type = getTarEntryType(entry, ReadEntry);
  return type === 'File' || type === 'OldFile' || type === 'ContiguousFile';
}

async function extractTar(
  filePath: string,
  extractDir: string,
  limits: DownloadLimits
): Promise<void> {
  const tar = await import('tar');
  const state: ExtractState = { bytes: 0, entries: 0 };
  let validationError: Diagnostic | undefined;

  await tar.x({
    strict: true,
    filter(entryPath, entry) {
      if (validationError) return false;

      try {
        const safePath = validateArchivePath(entryPath);
        if (safePath === null) {
          throw diagnostics.SKILLS_ARCHIVE_UNSAFE_PATH({ path: entryPath });
        }

        const targetPath = join(extractDir, safePath);
        if (!isPathSafe(extractDir, targetPath)) {
          throw diagnostics.SKILLS_ARCHIVE_UNSAFE_PATH({ path: entryPath });
        }

        incrementEntry(state, entry.size, limits);

        if (isTarEntryFile(entry, tar.ReadEntry)) {
          return true;
        }

        return getTarEntryType(entry, tar.ReadEntry) === 'Directory';
      } catch (error) {
        if (isRejectedArchive(error)) {
          validationError = error;
          return false;
        }
        throw error;
      }
    },
    cwd: extractDir,
    preservePaths: false,
    noChmod: true,
    file: filePath,
  });

  if (validationError) {
    throw validationError;
  }
}

async function readHeaderBytes(filePath: string, maxBytes = 512): Promise<Buffer> {
  const handle = await open(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function tryExtractArchive(
  filePath: string,
  extractDir: string,
  limits: DownloadLimits
): Promise<boolean> {
  const header = await readHeaderBytes(filePath, 512);
  const isZip = header[0] === 0x50 && header[1] === 0x4b;
  const isGzip = header[0] === 0x1f && header[1] === 0x8b;

  try {
    if (isZip) {
      await extractZip(filePath, extractDir, limits);
      return true;
    }

    if (isGzip) {
      await extractTar(filePath, extractDir, limits);
      return true;
    }

    await extractTar(filePath, extractDir, limits);
    return true;
  } catch (error) {
    await rm(extractDir, { recursive: true, force: true }).catch(() => {});
    await mkdir(extractDir, { recursive: true });
    if (isRejectedArchive(error)) {
      throw error;
    }
    return false;
  }
}

async function getSingleTopLevelDirectory(dir: string): Promise<string | null> {
  const { readdir } = await import('node:fs/promises');
  const entries = await readdir(dir, { withFileTypes: true });
  const visibleEntries = entries.filter((entry) => entry.name !== '__MACOSX');
  if (visibleEntries.length !== 1 || !visibleEntries[0]!.isDirectory()) return null;
  return join(dir, visibleEntries[0]!.name);
}

export async function downloadSource(
  url: string,
  options: DownloadSourceOptions = {}
): Promise<DownloadedSource> {
  const limits = getDownloadLimits(options);
  const tempDir = await mkdtemp(join(tmpdir(), 'skills-download-'));
  const downloadedFile = join(tempDir, 'source.download');
  const extractDir = join(tempDir, 'extract');

  try {
    await downloadToFile(url, downloadedFile, limits);

    const downloadedStats = await stat(downloadedFile);
    if (downloadedStats.size === 0) {
      throw diagnostics.SKILLS_DOWNLOAD_EMPTY();
    }

    if (await isValidSkillMarkdown(downloadedFile)) {
      const skillDir = join(tempDir, 'skill');
      await mkdir(skillDir, { recursive: true });
      await writeFile(join(skillDir, 'SKILL.md'), await readFile(downloadedFile));
      return { rootDir: skillDir, tempDir, kind: 'skill-md' };
    }

    await mkdir(extractDir, { recursive: true });
    if (await tryExtractArchive(downloadedFile, extractDir, limits)) {
      const rootDir = (await getSingleTopLevelDirectory(extractDir)) ?? extractDir;
      return { rootDir, tempDir, kind: 'archive' };
    }

    throw diagnostics.SKILLS_DOWNLOAD_NOT_A_SKILL();
  } catch (error) {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
