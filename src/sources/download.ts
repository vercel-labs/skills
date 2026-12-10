import { createWriteStream, type Stats } from 'node:fs';
import { mkdir, mkdtemp, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, normalize, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type * as Tar from 'tar';
import type { Diagnostic } from 'nostics';
import { readZipArchive } from './archive.ts';
import { diagnostics, rejectedArchiveDiagnostics } from '../diagnostics.ts';
import { parseFrontmatterAsync } from '../skills/frontmatter-fast.ts';
import { isGiteaHost } from './github-host.ts';
import { giteaAuthorizationHeader } from '../lock/global.ts';

const DEFAULT_DOWNLOAD_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_EXTRACT_MAX_BYTES = 25 * 1024 * 1024;
const DEFAULT_EXTRACT_MAX_FILES = 1000;
const FETCH_TIMEOUT_MS = 30_000;

interface DownloadLimits {
  downloadMaxBytes: number;
  extractMaxBytes: number;
  extractMaxFiles: number;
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

function resolveLimit(envName: string, optionValue: number | undefined, fallback: number): number {
  const defaultValue =
    typeof optionValue === 'number' && Number.isInteger(optionValue) && optionValue > 0
      ? optionValue
      : fallback;
  const envValue = Number.parseInt(process.env[envName] ?? '', 10);
  return Number.isFinite(envValue) && envValue > 0 ? envValue : defaultValue;
}

function isPathSafe(basePath: string, targetPath: string): boolean {
  const normalizedBase = normalize(resolve(basePath));
  const normalizedTarget = normalize(resolve(targetPath));
  return normalizedTarget.startsWith(normalizedBase + sep) || normalizedTarget === normalizedBase;
}

function validateArchivePath(entryPath: string): string | null {
  const normalized = entryPath.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized || normalized.endsWith('/')) return normalized;
  if (normalized.startsWith('/') || /^[a-zA-Z]:\//.test(normalized)) return null;
  if (normalized.split('/').includes('..')) return null;
  return normalized;
}

/** A readable archive whose contents are refused, as opposed to one that is not an archive at all. */
function isRejectedArchive(error: unknown): error is Diagnostic {
  return rejectedArchiveDiagnostics.is(error);
}

/** GITEA_TOKEN header for downloads from a known Gitea/Forgejo host, if configured. */
function giteaDownloadHeaders(url: string): Record<string, string> | undefined {
  let hostname: string;
  try {
    hostname = new URL(url).hostname;
  } catch {
    return undefined;
  }
  if (!isGiteaHost(hostname)) return undefined;
  const authorization = giteaAuthorizationHeader();
  return authorization ? { Authorization: authorization } : undefined;
}

async function downloadToFile(url: string, targetFile: string, maxBytes: number): Promise<void> {
  const response = await fetch(url, {
    headers: giteaDownloadHeaders(url),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    redirect: 'follow',
  });
  if (!response.ok) {
    throw diagnostics.SKILLS_DOWNLOAD_HTTP_ERROR({ status: response.status });
  }

  const contentLength = Number.parseInt(response.headers.get('content-length') ?? '', 10);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw diagnostics.SKILLS_DOWNLOAD_TOO_LARGE({ maxBytes });
  }
  if (!response.body) {
    throw diagnostics.SKILLS_DOWNLOAD_NO_BODY();
  }

  let downloadedBytes = 0;
  const limitStream = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      downloadedBytes += chunk.byteLength;
      if (downloadedBytes > maxBytes) {
        throw diagnostics.SKILLS_DOWNLOAD_TOO_LARGE({ maxBytes });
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
  if (entry instanceof ReadEntry) return entry.type;
  if (entry.isFile()) return 'File';
  if (entry.isDirectory()) return 'Directory';
  return '';
}

async function extractTar(
  filePath: string,
  extractDir: string,
  limits: DownloadLimits
): Promise<void> {
  // Load `tar` lazily so non-tar commands do not pay its startup cost.
  const tar = await import('tar');
  let extractedBytes = 0;
  let entryCount = 0;
  let validationError: Diagnostic | undefined;

  await tar.x({
    strict: true,
    cwd: extractDir,
    preservePaths: false,
    noChmod: true,
    file: filePath,
    filter(entryPath, entry) {
      if (validationError) return false;
      try {
        const safePath = validateArchivePath(entryPath);
        if (safePath === null || !isPathSafe(extractDir, join(extractDir, safePath))) {
          throw diagnostics.SKILLS_ARCHIVE_UNSAFE_PATH({ path: entryPath });
        }

        entryCount += 1;
        if (entryCount > limits.extractMaxFiles) {
          throw diagnostics.SKILLS_ARCHIVE_TOO_MANY_FILES({
            count: entryCount,
            max: limits.extractMaxFiles,
            overrideEnv: 'SKILLS_EXTRACT_MAX_FILES',
          });
        }

        extractedBytes += entry.size;
        if (extractedBytes > limits.extractMaxBytes) {
          throw diagnostics.SKILLS_ARCHIVE_TOO_LARGE({
            maxBytes: limits.extractMaxBytes,
            overrideEnv: 'SKILLS_EXTRACT_MAX_BYTES',
          });
        }

        const entryType = getTarEntryType(entry, tar.ReadEntry);
        return (
          entryType === 'File' ||
          entryType === 'OldFile' ||
          entryType === 'ContiguousFile' ||
          entryType === 'Directory'
        );
      } catch (error) {
        if (isRejectedArchive(error)) {
          validationError = error;
          return false;
        }
        throw error;
      }
    },
  });

  if (validationError) throw validationError;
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

  try {
    if (isZip) {
      await extractZip(filePath, extractDir, limits);
    } else {
      await extractTar(filePath, extractDir, limits);
    }
    return true;
  } catch (error) {
    await rm(extractDir, { recursive: true, force: true }).catch(() => {});
    await mkdir(extractDir, { recursive: true });
    if (isRejectedArchive(error)) throw error;
    return false;
  }
}

async function getSingleTopLevelDirectory(dir: string): Promise<string | null> {
  const entries = await readdir(dir, { withFileTypes: true });
  const visibleEntries = entries.filter((entry) => entry.name !== '__MACOSX');
  if (visibleEntries.length !== 1 || !visibleEntries[0]!.isDirectory()) return null;
  return join(dir, visibleEntries[0]!.name);
}

export async function downloadSource(
  url: string,
  options: DownloadSourceOptions = {}
): Promise<DownloadedSource> {
  const limits: DownloadLimits = {
    downloadMaxBytes: resolveLimit(
      'SKILLS_DOWNLOAD_MAX_BYTES',
      options.downloadMaxBytes,
      DEFAULT_DOWNLOAD_MAX_BYTES
    ),
    extractMaxBytes: resolveLimit(
      'SKILLS_EXTRACT_MAX_BYTES',
      options.extractMaxBytes,
      DEFAULT_EXTRACT_MAX_BYTES
    ),
    extractMaxFiles: resolveLimit(
      'SKILLS_EXTRACT_MAX_FILES',
      options.extractMaxFiles,
      DEFAULT_EXTRACT_MAX_FILES
    ),
  };

  const tempDir = await mkdtemp(join(tmpdir(), 'skills-download-'));
  const downloadedFile = join(tempDir, 'source.download');
  const extractDir = join(tempDir, 'extract');

  try {
    await downloadToFile(url, downloadedFile, limits.downloadMaxBytes);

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
