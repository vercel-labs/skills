import { p } from '../ui/prompts.ts';
import { pc } from '../ui/color.ts';
import { spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import type { Diagnostic } from 'nostics';
import { diagnostics } from '../diagnostics.ts';
import { downloadSource, type DownloadedSource } from '../sources/download.ts';
import { cleanupTempDir } from '../sources/git.ts';
import { sanitizeName } from '../agents/installer.ts';
import { sanitizeMetadata, stripTerminalEscapes } from '../skills/sanitize.ts';
import { searchMultiselect } from '../ui/search-multiselect.ts';
import { discoverSkills } from '../skills/discovery.ts';

const NOTION_API_VERSION = '2026-03-11';
const NTN_TIMEOUT_MS = 30_000;
const NTN_MAX_BUFFER_BYTES = 10 * 1024 * 1024;
const NOTION_DOWNLOAD_MAX_BYTES = 50 * 1024 * 1024;
const NOTION_EXTRACT_MAX_BYTES = 100 * 1024 * 1024;
const NOTION_EXTRACT_MAX_FILES = 5000;

export interface NotionPack {
  id: string;
  name: string;
  description: string;
  version_id: string;
}

interface NotionPackListResponse {
  results: NotionPack[];
  next_cursor: string | null;
  has_more: boolean;
}

interface NotionDirectory {
  id: string;
  version_id: string;
  url: string;
}

/** A directory a Notion install was downloaded into, and the URL that downloads it again. */
export interface NotionDownloadRoot {
  url: string;
  rootDir: string;
}

export interface PreparedNotionPackSource {
  rootDir: string;
  tempDir: string;
  packCount: number;
  skillCount: number;
  /** One per selected pack, so each skill can be locked to its pack. */
  downloads: NotionDownloadRoot[];
}

export interface PreparedNotionSkillSource {
  rootDir: string;
  tempDir: string;
  downloads: NotionDownloadRoot[];
}

export interface NotionPackSelectorOptions {
  yes?: boolean;
  list?: boolean;
  skill?: string[];
}

export type NtnRunner = (args: string[]) => Promise<string>;

interface FetchNotionPacksOptions {
  runNtn?: NtnRunner;
}

interface PrepareNotionPackSourceOptions extends NotionPackSelectorOptions {
  runNtn?: NtnRunner;
  download?: (url: string) => Promise<DownloadedSource>;
  discover?: typeof discoverSkills;
}

interface PrepareNotionSkillSourceOptions {
  runNtn?: NtnRunner;
  download?: (url: string) => Promise<DownloadedSource>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw diagnostics.SKILLS_NOTION_RESPONSE_MISSING_FIELD({ response: 'response', field });
  }
  return value;
}

function optionalMetadata(value: unknown, field: string): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') {
    throw diagnostics.SKILLS_NOTION_RESPONSE_INVALID_FIELD({ response: 'response', field });
  }
  return sanitizeMetadata(value);
}

function parsePack(value: unknown): NotionPack | null {
  if (!isRecord(value)) {
    throw diagnostics.SKILLS_NOTION_INVALID_PACK();
  }

  if (typeof value.name !== 'string') {
    throw diagnostics.SKILLS_NOTION_RESPONSE_MISSING_FIELD({
      response: 'response',
      field: 'pack.name',
    });
  }
  const name = sanitizeMetadata(value.name);
  if (!name) return null;

  return {
    id: assertString(value.id, 'pack.id'),
    name,
    description: optionalMetadata(value.description, 'pack.description'),
    version_id: assertString(value.version_id, 'pack.version_id'),
  };
}

function parsePackList(value: unknown): NotionPackListResponse {
  if (!isRecord(value) || !Array.isArray(value.results)) {
    throw diagnostics.SKILLS_NOTION_INVALID_LIST_RESPONSE();
  }
  if (typeof value.has_more !== 'boolean') {
    throw diagnostics.SKILLS_NOTION_RESPONSE_MISSING_FIELD({
      response: 'list response',
      field: 'has_more',
    });
  }

  const nextCursor = value.next_cursor;
  if (nextCursor !== null && typeof nextCursor !== 'string') {
    throw diagnostics.SKILLS_NOTION_RESPONSE_INVALID_FIELD({
      response: 'list response',
      field: 'next_cursor',
    });
  }

  const results = value.results.map(parsePack).filter((pack) => pack !== null);

  return {
    results,
    next_cursor: nextCursor,
    has_more: value.has_more,
  };
}

function parseDirectory(value: unknown, label: string): NotionDirectory {
  if (!isRecord(value)) {
    throw diagnostics.SKILLS_NOTION_INVALID_DIRECTORY_RESPONSE({ label });
  }

  const url = assertString(value.url, `${label} directory url`);
  if (!isAllowedDirectoryUrl(url)) {
    throw diagnostics.SKILLS_NOTION_INVALID_DIRECTORY_RESPONSE({ label });
  }

  return {
    id: assertString(value.id, `${label} directory id`),
    version_id: assertString(value.version_id, `${label} directory version_id`),
    url,
  };
}

/** Directory downloads must use https:, or http: only for loopback hosts (local test servers). */
function isAllowedDirectoryUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}

function downloadNotionDirectory(url: string): Promise<DownloadedSource> {
  return downloadSource(url, {
    downloadMaxBytes: NOTION_DOWNLOAD_MAX_BYTES,
    extractMaxBytes: NOTION_EXTRACT_MAX_BYTES,
    extractMaxFiles: NOTION_EXTRACT_MAX_FILES,
  });
}

function debugNtn(args: string[]): void {
  if (process.env.SKILLS_DEBUG === '1') {
    console.error(`[notion] ntn ${args.join(' ')}`);
  }
}

export async function runNtnApi(args: string[]): Promise<string> {
  debugNtn(args);
  return new Promise((resolve, reject) => {
    const child = spawn('ntn', args, {
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let outputBytes = 0;
    let settled = false;

    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      callback();
    };
    const fail = (error: Diagnostic): void => finish(() => reject(error));
    const append = (chunks: Buffer[], chunk: Buffer): void => {
      outputBytes += chunk.length;
      if (outputBytes > NTN_MAX_BUFFER_BYTES) {
        child.kill('SIGTERM');
        fail(diagnostics.SKILLS_NOTION_API_OUTPUT_TOO_LARGE());
        return;
      }
      chunks.push(chunk);
    };

    const timeout = setTimeout(() => {
      child.kill('SIGTERM');
      fail(diagnostics.SKILLS_NOTION_API_TIMEOUT({ seconds: NTN_TIMEOUT_MS / 1000 }));
    }, NTN_TIMEOUT_MS);

    child.stdout.on('data', (chunk: Buffer) => append(stdoutChunks, chunk));
    child.stderr.on('data', (chunk: Buffer) => append(stderrChunks, chunk));
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        fail(diagnostics.SKILLS_NOTION_CLI_MISSING({ cause: error }));
        return;
      }
      fail(
        diagnostics.SKILLS_NOTION_CLI_START_FAILED({
          detail: stripTerminalEscapes(error.message),
          cause: error,
        })
      );
    });
    child.on('close', (code) => {
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = stripTerminalEscapes(Buffer.concat(stderrChunks).toString('utf8')).trim();
      if (code === 0) {
        finish(() => resolve(stdout));
        return;
      }
      fail(diagnostics.SKILLS_NOTION_API_FAILED({ stderr, exitCode: code }));
    });
  });
}

async function fetchNotionJson(
  args: string[],
  label: string,
  runNtn: NtnRunner = runNtnApi
): Promise<unknown> {
  const output = await runNtn(['api', ...args, '--notion-version', NOTION_API_VERSION]);
  try {
    return JSON.parse(output) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw diagnostics.SKILLS_NOTION_INVALID_JSON({ label, cause: error });
    }
    throw error;
  }
}

export async function fetchNotionPacks(
  options: FetchNotionPacksOptions = {}
): Promise<NotionPack[]> {
  const runNtn = options.runNtn ?? runNtnApi;
  const packs: NotionPack[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | null = null;

  do {
    const args = ['/v1/ai/plugins', 'page_size==100'];
    if (cursor) args.push(`start_cursor==${cursor}`);
    const value = await fetchNotionJson(args, 'the Notion packs list', runNtn);

    const page = parsePackList(value);
    packs.push(...page.results);

    if (!page.has_more) break;
    if (!page.next_cursor || seenCursors.has(page.next_cursor)) {
      throw diagnostics.SKILLS_NOTION_INVALID_CURSOR();
    }
    cursor = page.next_cursor;
    seenCursors.add(cursor);
  } while (cursor);

  return packs;
}

export async function fetchNotionPackDirectory(
  pack: NotionPack,
  options: FetchNotionPacksOptions = {}
): Promise<NotionDirectory> {
  const value = await fetchNotionJson(
    [`/v1/ai/plugins/${encodeURIComponent(pack.id)}`],
    `Notion pack ${JSON.stringify(pack.name)}`,
    options.runNtn
  );

  const directory = parseDirectory(value, 'pack');
  if (directory.id !== pack.id || directory.version_id !== pack.version_id) {
    throw diagnostics.SKILLS_NOTION_PACK_CHANGED({ pack: pack.name });
  }
  return directory;
}

/** Workspace `ntn` is authenticated against. Null on any failure, so a probe
 *  can never block an install. */
export async function fetchNotionWorkspaceName(
  options: FetchNotionPacksOptions = {}
): Promise<string | null> {
  const runNtn = options.runNtn ?? runNtnApi;
  try {
    const args = ['api', '/v1/users/me', '--notion-version', NOTION_API_VERSION];
    const value = JSON.parse(await runNtn(args)) as unknown;
    if (!isRecord(value) || !isRecord(value.bot)) return null;
    const name = value.bot.workspace_name;
    return typeof name === 'string' && name.length > 0 ? sanitizeMetadata(name) : null;
  } catch {
    return null;
  }
}

function inWorkspace(workspace: string | null): string {
  return workspace ? ` in workspace ${pc.cyan(workspace)}` : '';
}

export function isNotionSource(source: string): boolean {
  return source.toLowerCase() === 'notion';
}

const NOTION_HOSTNAME = /(^|\.)notion\.(so|com)$/;
const NOTION_PAGE_ID =
  /(?:^|-)([0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

function formatPageId(rawId: string): string {
  const hex = rawId.replace(/-/g, '');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Page ID from a Notion page URL, else null so other source formats still
 *  fall through to the ordinary handling. */
export function parseNotionSkillUrl(source: string): string | null {
  let url: URL;
  try {
    url = new URL(source);
  } catch {
    return null;
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (!NOTION_HOSTNAME.test(url.hostname.toLowerCase())) return null;

  const lastSegment = url.pathname.split('/').filter(Boolean).pop();
  if (!lastSegment) return null;

  let decoded: string;
  try {
    decoded = decodeURIComponent(lastSegment);
  } catch {
    decoded = lastSegment;
  }

  const match = decoded.toLowerCase().match(NOTION_PAGE_ID);
  return match ? formatPageId(match[1]!) : null;
}

const NOTION_PACK_URL_PREFIX = 'notion://packs/';

/**
 * The lock URL of a Notion pack. ntn hands out a temporary download URL, so
 * the lock records the pack id and `update` asks ntn for a fresh one.
 */
export function notionPackUrl(packId: string): string {
  return NOTION_PACK_URL_PREFIX + encodeURIComponent(packId);
}

function parseNotionPackUrl(url: string): string | null {
  if (!url.startsWith(NOTION_PACK_URL_PREFIX)) return null;
  const id = decodeURIComponent(url.slice(NOTION_PACK_URL_PREFIX.length));
  return id || null;
}

/** The lock URL of a Notion skill page: its id only, without the title slug or query. */
export function notionPageUrl(pageId: string): string {
  return `https://www.notion.so/${pageId.replace(/-/g, '')}`;
}

export function isNotionPackUrl(url: string): boolean {
  return parseNotionPackUrl(url) !== null;
}

/**
 * Download a Notion pack or skill page recorded in a lock file, without
 * terminal output. Null when `url` is not a Notion lock URL.
 */
export async function downloadNotionUrl(
  url: string,
  options: PrepareNotionSkillSourceOptions = {}
): Promise<DownloadedSource | null> {
  const download = options.download ?? downloadNotionDirectory;
  const packId = parseNotionPackUrl(url);
  if (packId) {
    const packs = await fetchNotionPacks({ runNtn: options.runNtn });
    const pack = packs.find((candidate) => candidate.id === packId);
    if (!pack) throw diagnostics.SKILLS_NOTION_NO_MATCHING_PACKS({ requested: [packId] });
    const directory = await fetchNotionPackDirectory(pack, { runNtn: options.runNtn });
    return download(directory.url);
  }
  const pageId = parseNotionSkillUrl(url);
  if (pageId) {
    const directory = await fetchNotionSkillDirectory(pageId, { runNtn: options.runNtn });
    return download(directory.url);
  }
  return null;
}

export async function fetchNotionSkillDirectory(
  pageId: string,
  options: FetchNotionPacksOptions = {}
): Promise<NotionDirectory> {
  const value = await fetchNotionJson(
    [`/v1/ai/skills/${encodeURIComponent(pageId)}`],
    `Notion skill ${pageId}`,
    options.runNtn
  );

  return parseDirectory(value, 'skill');
}

/** The archive's one top-level directory holds SKILL.md, so the extracted root
 *  is already usable as a local source. */
export async function prepareNotionSkillSource(
  pageId: string,
  options: PrepareNotionSkillSourceOptions = {}
): Promise<PreparedNotionSkillSource> {
  const download = options.download ?? downloadNotionDirectory;
  const spinner = p.spinner();
  spinner.start('Fetching Notion skill with ntn…');

  try {
    const [directory, workspace] = await Promise.all([
      fetchNotionSkillDirectory(pageId, { runNtn: options.runNtn }),
      fetchNotionWorkspaceName({ runNtn: options.runNtn }),
    ]);
    const downloaded = await download(directory.url);
    spinner.stop(`Downloaded skill from Notion${inWorkspace(workspace)}`);
    return {
      rootDir: downloaded.rootDir,
      tempDir: downloaded.tempDir,
      downloads: [{ url: notionPageUrl(pageId), rootDir: downloaded.rootDir }],
    };
  } catch (error) {
    spinner.stop(pc.red('Failed to prepare Notion skill'));
    throw error;
  }
}

function normalizeSelector(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

function filterPacks(packs: NotionPack[], selectors: string[]): NotionPack[] {
  if (selectors.includes('*')) return packs;
  const normalized = new Set(selectors.map(normalizeSelector));
  return packs.filter(
    (pack) => normalized.has(normalizeSelector(pack.name)) || normalized.has(pack.id.toLowerCase())
  );
}

function sortedPacks(packs: NotionPack[]): NotionPack[] {
  return [...packs].sort((a, b) => a.name.localeCompare(b.name));
}

function printAvailablePacks(packs: NotionPack[]): void {
  console.log();
  p.log.step(pc.bold('Available Notion packs'));
  for (const pack of sortedPacks(packs)) {
    p.log.message(pc.cyan(pack.name));
    if (pack.description) p.log.message(`  ${pc.dim(pack.description)}`);
  }
}

export async function prepareNotionPackSource(
  options: PrepareNotionPackSourceOptions = {}
): Promise<PreparedNotionPackSource | null> {
  const spinner = p.spinner();
  spinner.start('Fetching Notion packs with ntn…');

  let packs: NotionPack[];
  let workspace: string | null = null;
  try {
    [packs, workspace] = await Promise.all([
      fetchNotionPacks({ runNtn: options.runNtn }),
      fetchNotionWorkspaceName({ runNtn: options.runNtn }),
    ]);
  } catch (error) {
    spinner.stop(pc.red('Failed to load Notion packs'));
    throw error;
  }

  spinner.stop(
    `Found ${pc.green(packs.length)} Notion pack${packs.length === 1 ? '' : 's'}${inWorkspace(workspace)}`
  );
  if (packs.length === 0) {
    throw diagnostics.SKILLS_NOTION_NO_PACKS();
  }

  if (options.list) {
    printAvailablePacks(packs);
    p.outro(pc.dim('Select a pack by running the command without --list.'));
    return null;
  }

  let selectedPacks: NotionPack[];
  if (options.skill && options.skill.length > 0) {
    selectedPacks = filterPacks(packs, options.skill);
    if (selectedPacks.length === 0) {
      throw diagnostics.SKILLS_NOTION_NO_MATCHING_PACKS({ requested: options.skill });
    }
  } else if (options.yes || !process.stdin.isTTY) {
    selectedPacks = packs;
  } else {
    const selected = await searchMultiselect({
      message: `Select Notion packs to install ${pc.dim('(space to toggle)')}`,
      items: sortedPacks(packs).map((pack) => ({
        value: pack,
        label: pack.name,
        detail: pack.description || 'Notion plugin pack',
      })),
      required: true,
      maxVisible: 20,
      searchable: false,
      showDetail: true,
      showSelectedSummary: false,
    });

    if (typeof selected === 'symbol') {
      p.cancel('Selection cancelled');
      return null;
    }
    selectedPacks = selected as NotionPack[];
  }

  p.note(
    selectedPacks.map((pack) => pc.cyan(pack.name)).join('\n'),
    `Selected ${selectedPacks.length} Notion pack${selectedPacks.length === 1 ? '' : 's'}`
  );

  const stagingDir = await mkdtemp(join(tmpdir(), 'skills-notion-'));
  const packsDir = join(stagingDir, 'packs');
  const manifestPlugins: Array<{ name: string; source: string; skills: string[] }> = [];
  const downloads: NotionDownloadRoot[] = [];
  const download = options.download ?? downloadNotionDirectory;
  const discover = options.discover ?? discoverSkills;
  let skillCount = 0;

  spinner.start('Preparing selected Notion packs…');
  try {
    await mkdir(packsDir, { recursive: true });

    for (const [index, pack] of selectedPacks.entries()) {
      let downloaded: DownloadedSource | null = null;
      try {
        const directory = await fetchNotionPackDirectory(pack, { runNtn: options.runNtn });
        downloaded = await download(directory.url);
        const skills = await discover(downloaded.rootDir, undefined, {
          includeInternal: true,
          fullDepth: true,
        });
        if (skills.length === 0) {
          throw diagnostics.SKILLS_NOTION_PACK_NO_SKILLS();
        }

        const directoryName = `pack-${index + 1}-${sanitizeName(pack.name).slice(0, 100)}`;
        const targetDir = join(packsDir, directoryName);
        await cp(downloaded.rootDir, targetDir, {
          recursive: true,
          force: false,
          errorOnExist: true,
        });

        downloads.push({ url: notionPackUrl(pack.id), rootDir: targetDir });
        manifestPlugins.push({
          name: pack.name,
          source: `./${directoryName}`,
          skills: skills.map((skill) => {
            const skillPath = relative(downloaded!.rootDir, skill.path).split(sep).join('/');
            return skillPath ? `./${skillPath}` : './.';
          }),
        });
        skillCount += skills.length;
      } catch (error) {
        const detail = error instanceof Error ? error.message : 'Unknown error';
        throw diagnostics.SKILLS_NOTION_PACK_PREPARE_FAILED({
          pack: pack.name,
          detail,
          cause: error,
        });
      } finally {
        if (downloaded) await cleanupTempDir(downloaded.tempDir).catch(() => {});
      }
    }

    const manifestDir = join(stagingDir, '.claude-plugin');
    await mkdir(manifestDir, { recursive: true });
    await writeFile(
      join(manifestDir, 'marketplace.json'),
      `${JSON.stringify(
        {
          metadata: { pluginRoot: './packs' },
          plugins: manifestPlugins,
        },
        null,
        2
      )}\n`,
      'utf8'
    );

    spinner.stop(
      `Prepared ${pc.green(selectedPacks.length)} Notion pack${selectedPacks.length === 1 ? '' : 's'} with ${pc.green(skillCount)} skill${skillCount === 1 ? '' : 's'}`
    );
    return {
      rootDir: stagingDir,
      tempDir: stagingDir,
      packCount: selectedPacks.length,
      skillCount,
      downloads,
    };
  } catch (error) {
    spinner.stop(pc.red('Failed to prepare Notion packs'));
    await cleanupTempDir(stagingDir).catch(() => {});
    throw error;
  }
}
