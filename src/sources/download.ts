import { createWriteStream, type Stats } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, normalize, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import * as tar from 'tar';
import type { Diagnostic } from 'nostics';
import { readZipArchive } from './archive.ts';
import { diagnostics as D, rejectedArchiveDiagnostics } from '../diagnostics.ts';
import { parseFrontmatter } from '../skills/frontmatter.ts';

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
type Limits = { dl: number; maxBytes: number; maxFiles: number };

const limit = (env: string, opt: number | undefined, fallback: number): number => {
  const base = typeof opt === 'number' && Number.isInteger(opt) && opt > 0 ? opt : fallback;
  const n = Number.parseInt(process.env[env] ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : base;
};
const isPathSafe = (base: string, target: string): boolean => {
  const [b, t] = [normalize(resolve(base)), normalize(resolve(target))];
  return t.startsWith(b + sep) || t === b;
};
const safeTarPath = (p: string): string | null => {
  const n = p.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!n || n.endsWith('/')) return n;
  return n.startsWith('/') || /^[a-zA-Z]:\//.test(n) || n.split('/').includes('..') ? null : n;
};

async function downloadToFile(url: string, targetFile: string, maxBytes: number) {
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000), redirect: 'follow' });
  if (!res.ok) throw D.SKILLS_DOWNLOAD_HTTP_ERROR({ status: res.status });
  const len = Number.parseInt(res.headers.get('content-length') ?? '', 10);
  if (Number.isFinite(len) && len > maxBytes) throw D.SKILLS_DOWNLOAD_TOO_LARGE({ maxBytes });
  if (!res.body) throw D.SKILLS_DOWNLOAD_NO_BODY();
  let got = 0;
  const limiter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, ctrl) {
      if ((got += chunk.byteLength) > maxBytes) throw D.SKILLS_DOWNLOAD_TOO_LARGE({ maxBytes });
      ctrl.enqueue(chunk);
    },
  });
  await pipeline(res.body.pipeThrough(limiter), createWriteStream(targetFile));
}

async function extractTar(file: string, cwd: string, lim: Limits) {
  let [bytes, entries] = [0, 0];
  let err: Diagnostic | undefined;
  await tar.x({
    strict: true,
    cwd,
    preservePaths: false,
    noChmod: true,
    file,
    filter(p, e: tar.ReadEntry | Stats) {
      if (err) return false;
      try {
        const sp = safeTarPath(p);
        if (sp === null || !isPathSafe(cwd, join(cwd, sp)))
          throw D.SKILLS_ARCHIVE_UNSAFE_PATH({ path: p });
        if (++entries > lim.maxFiles)
          throw D.SKILLS_ARCHIVE_TOO_MANY_FILES({
            count: entries,
            max: lim.maxFiles,
            overrideEnv: 'SKILLS_EXTRACT_MAX_FILES',
          });
        if ((bytes += e.size) > lim.maxBytes)
          throw D.SKILLS_ARCHIVE_TOO_LARGE({
            maxBytes: lim.maxBytes,
            overrideEnv: 'SKILLS_EXTRACT_MAX_BYTES',
          });
        const t =
          e instanceof tar.ReadEntry
            ? e.type
            : e.isFile()
              ? 'File'
              : e.isDirectory()
                ? 'Directory'
                : '';
        return t === 'File' || t === 'OldFile' || t === 'ContiguousFile' || t === 'Directory';
      } catch (ex) {
        if (rejectedArchiveDiagnostics.is(ex)) {
          err = ex;
          return false;
        }
        throw ex;
      }
    },
  });
  if (err) throw err;
}

async function tryExtract(file: string, dir: string, lim: Limits): Promise<boolean> {
  const buf = await readFile(file);
  try {
    if (buf[0] === 0x50 && buf[1] === 0x4b) {
      const { files, executables } = readZipArchive(buf, {
        maxExtractedBytes: lim.maxBytes,
        maxEntries: lim.maxFiles,
      });
      for (const [p, data] of files) {
        const target = join(dir, p);
        if (!isPathSafe(dir, target)) throw D.SKILLS_ARCHIVE_UNSAFE_PATH({ path: p });
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, data, { mode: executables.has(p) ? 0o755 : undefined });
      }
    } else await extractTar(file, dir, lim);
    return true;
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    await mkdir(dir, { recursive: true });
    if (rejectedArchiveDiagnostics.is(error)) throw error;
    return false;
  }
}

export async function downloadSource(
  url: string,
  options: DownloadSourceOptions = {}
): Promise<DownloadedSource> {
  const lim: Limits = {
    dl: limit('SKILLS_DOWNLOAD_MAX_BYTES', options.downloadMaxBytes, 10 * 1024 * 1024),
    maxBytes: limit('SKILLS_EXTRACT_MAX_BYTES', options.extractMaxBytes, 25 * 1024 * 1024),
    maxFiles: limit('SKILLS_EXTRACT_MAX_FILES', options.extractMaxFiles, 1000),
  };
  const tempDir = await mkdtemp(join(tmpdir(), 'skills-download-'));
  const file = join(tempDir, 'source.download');
  const extractDir = join(tempDir, 'extract');
  try {
    await downloadToFile(url, file, lim.dl);
    if ((await stat(file)).size === 0) throw D.SKILLS_DOWNLOAD_EMPTY();
    const isSkillMd = await readFile(file, 'utf-8')
      .then((c) => {
        const { data } = parseFrontmatter(c);
        return typeof data.name === 'string' && typeof data.description === 'string';
      })
      .catch(() => false);
    if (isSkillMd) {
      const rootDir = join(tempDir, 'skill');
      await mkdir(rootDir, { recursive: true });
      await writeFile(join(rootDir, 'SKILL.md'), await readFile(file));
      return { rootDir, tempDir, kind: 'skill-md' };
    }
    await mkdir(extractDir, { recursive: true });
    if (await tryExtract(file, extractDir, lim)) {
      const vis = (await readdir(extractDir, { withFileTypes: true })).filter(
        (e) => e.name !== '__MACOSX'
      );
      const rootDir =
        vis.length === 1 && vis[0]!.isDirectory() ? join(extractDir, vis[0]!.name) : extractDir;
      return { rootDir, tempDir, kind: 'archive' };
    }
    throw D.SKILLS_DOWNLOAD_NOT_A_SKILL();
  } catch (error) {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
