import { p } from '../ui/prompts.ts';
import { pc } from '../ui/color.ts';
import { spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import type { Diagnostic } from 'nostics';
import { diagnostics as D } from '../diagnostics.ts';
import { downloadSource, type DownloadedSource } from '../sources/download.ts';
import { cleanupTempDir } from '../sources/git.ts';
import { sanitizeName } from '../agents/installer.ts';
import { sanitizeMetadata as san, stripTerminalEscapes } from '../skills/sanitize.ts';
import { searchMultiselect } from '../ui/search-multiselect.ts';
import { discoverSkills } from '../skills/discovery.ts';

const [API_VER, TIMEOUT_MS, MAX_BUF, PACK_PREFIX] = [
  '2026-03-11',
  30_000,
  10 << 20,
  'notion://packs/',
];
const PAGE_ID_RE =
  /(?:^|-)([0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
export type NotionPack = Record<'id' | 'name' | 'description' | 'version_id', string>;
export type NotionDownloadRoot = { url: string; rootDir: string };
export type PreparedNotionSkillSource = Record<'rootDir' | 'tempDir', string> & {
  downloads: NotionDownloadRoot[];
};
export type PreparedNotionPackSource = PreparedNotionSkillSource & {
  packCount: number;
  skillCount: number;
};
export type NotionPackSelectorOptions = { yes?: boolean; list?: boolean; skill?: string[] };
export type NtnRunner = (args: string[]) => Promise<string>;
type NtnOpts = { runNtn?: NtnRunner };
type DlOpts = NtnOpts & { download?: (url: string) => Promise<DownloadedSource> };
type PackOpts = NotionPackSelectorOptions & DlOpts & { discover?: typeof discoverSkills };
type RK = 'response' | 'list response';
const isRec = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const tryOr = <T>(fn: () => T, fb: T): T => {
  try {
    return fn();
  } catch {
    return fb;
  }
};
const miss = (field: string, response: RK = 'response') =>
  D.SKILLS_NOTION_RESPONSE_MISSING_FIELD({ response, field });
const inv = (field: string, response: RK = 'response') =>
  D.SKILLS_NOTION_RESPONSE_INVALID_FIELD({ response, field });
const reqStr = (v: unknown, field: string) => {
  if (typeof v !== 'string' || !v.length) throw miss(field);
  return v;
};
const inWs = (ws: string | null) => (ws ? ` in workspace ${pc.cyan(ws)}` : '');
const plural = (n: number) => (n === 1 ? '' : 's');
const norm = (v: string) =>
  v
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
const dlDir = (u: string) =>
  downloadSource(u, {
    downloadMaxBytes: 50 << 20,
    extractMaxBytes: 100 << 20,
    extractMaxFiles: 5000,
  });
function parsePack(v: unknown): NotionPack | null {
  if (!isRec(v)) throw D.SKILLS_NOTION_INVALID_PACK();
  if (typeof v.name !== 'string') throw miss('pack.name');
  const name = san(v.name);
  if (!name) return null;
  if (v.description != null && typeof v.description !== 'string') throw inv('pack.description');
  const description = typeof v.description === 'string' ? san(v.description) : '';
  const [id, version_id] = [reqStr(v.id, 'pack.id'), reqStr(v.version_id, 'pack.version_id')];
  return { id, name, description, version_id };
}
function parseDir(v: unknown, label: string) {
  if (!isRec(v)) throw D.SKILLS_NOTION_INVALID_DIRECTORY_RESPONSE({ label });
  const url = reqStr(v.url, `${label} directory url`);
  const ok = tryOr(() => {
    const u = new URL(url);
    return (
      u.protocol === 'https:' ||
      (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname))
    );
  }, false);
  if (!ok) throw D.SKILLS_NOTION_INVALID_DIRECTORY_RESPONSE({ label });
  const id = reqStr(v.id, `${label} directory id`);
  return { id, version_id: reqStr(v.version_id, `${label} directory version_id`), url };
}
export async function runNtnApi(args: string[]): Promise<string> {
  if (process.env.SKILLS_DEBUG === '1') console.error(`[notion] ntn ${args.join(' ')}`);
  return new Promise((resolve, reject) => {
    const ch = spawn('ntn', args, { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    const [out, err]: [Buffer[], Buffer[]] = [[], []];
    let [bytes, done] = [0, false];
    const end = (cb: () => void) => !done && ((done = true), clearTimeout(t), cb());
    const fail = (d: Diagnostic) => end(() => reject(d));
    const push = (bufs: Buffer[], c: Buffer) => {
      if ((bytes += c.length) <= MAX_BUF) return void bufs.push(c);
      (ch.kill('SIGTERM'), fail(D.SKILLS_NOTION_API_OUTPUT_TOO_LARGE()));
    };
    const t = setTimeout(
      () => (ch.kill('SIGTERM'), fail(D.SKILLS_NOTION_API_TIMEOUT({ seconds: TIMEOUT_MS / 1000 }))),
      TIMEOUT_MS
    );
    (ch.stdout.on('data', (c: Buffer) => push(out, c)),
      ch.stderr.on('data', (c: Buffer) => push(err, c)));
    ch.on('error', (e: NodeJS.ErrnoException) => {
      const detail = stripTerminalEscapes(e.message);
      fail(
        e.code === 'ENOENT'
          ? D.SKILLS_NOTION_CLI_MISSING({ cause: e })
          : D.SKILLS_NOTION_CLI_START_FAILED({ detail, cause: e })
      );
    });
    ch.on('close', (code) => {
      if (code === 0) return end(() => resolve(Buffer.concat(out).toString('utf8')));
      const stderr = stripTerminalEscapes(Buffer.concat(err).toString('utf8')).trim();
      fail(D.SKILLS_NOTION_API_FAILED({ stderr, exitCode: code }));
    });
  });
}
async function fetchJson(args: string[], label: string, runNtn = runNtnApi) {
  const output = await runNtn(['api', ...args, '--notion-version', API_VER]);
  try {
    return JSON.parse(output) as unknown;
  } catch (e) {
    if (e instanceof SyntaxError) throw D.SKILLS_NOTION_INVALID_JSON({ label, cause: e });
    throw e;
  }
}
export async function fetchNotionPacks(opts: NtnOpts = {}) {
  const [packs, seen]: [NotionPack[], Set<string>] = [[], new Set()];
  let cursor: string | null = null;
  do {
    const q = ['/v1/ai/plugins', 'page_size==100', ...(cursor ? [`start_cursor==${cursor}`] : [])];
    const v = await fetchJson(q, 'the Notion packs list', opts.runNtn);
    if (!isRec(v) || !Array.isArray(v.results)) throw D.SKILLS_NOTION_INVALID_LIST_RESPONSE();
    if (typeof v.has_more !== 'boolean') throw miss('has_more', 'list response');
    const nc = v.next_cursor;
    if (nc !== null && typeof nc !== 'string') throw inv('next_cursor', 'list response');
    packs.push(...v.results.map(parsePack).filter((x) => x !== null));
    if (!v.has_more) break;
    if (!nc || seen.has(nc)) throw D.SKILLS_NOTION_INVALID_CURSOR();
    seen.add((cursor = nc));
  } while (cursor);
  return packs;
}
export async function fetchNotionPackDirectory(pack: NotionPack, opts: NtnOpts = {}) {
  const { id, version_id, name } = pack;
  const dir = parseDir(
    await fetchJson(
      [`/v1/ai/plugins/${encodeURIComponent(id)}`],
      `Notion pack ${JSON.stringify(name)}`,
      opts.runNtn
    ),
    'pack'
  );
  if (dir.id !== id || dir.version_id !== version_id)
    throw D.SKILLS_NOTION_PACK_CHANGED({ pack: name });
  return dir;
}
export const fetchNotionWorkspaceName = (opts: NtnOpts = {}) =>
  (opts.runNtn ?? runNtnApi)(['api', '/v1/users/me', '--notion-version', API_VER])
    .then((raw) => {
      const v = JSON.parse(raw) as unknown;
      const n = isRec(v) && isRec(v.bot) ? v.bot.workspace_name : null;
      return typeof n === 'string' && n.length ? san(n) : null;
    })
    .catch(() => null);
export const isNotionSource = (s: string) => s.toLowerCase() === 'notion';
export const notionPackUrl = (id: string) => PACK_PREFIX + encodeURIComponent(id);
const parsePackUrl = (u: string) =>
  u.startsWith(PACK_PREFIX) ? decodeURIComponent(u.slice(PACK_PREFIX.length)) || null : null;
export const notionPageUrl = (id: string) => `https://www.notion.so/${id.replace(/-/g, '')}`;
export const isNotionPackUrl = (u: string) => parsePackUrl(u) !== null;
export function parseNotionSkillUrl(source: string): string | null {
  const u = tryOr(() => new URL(source), null);
  const ok =
    u && /^https?:$/.test(u.protocol) && /(^|\.)notion\.(so|com)$/.test(u.hostname.toLowerCase());
  const seg = ok ? u.pathname.split('/').filter(Boolean).pop() : null;
  const raw = seg ? tryOr(() => decodeURIComponent(seg), seg) : '';
  const m = raw.toLowerCase().match(PAGE_ID_RE);
  if (!m) return null;
  const h = m[1]!.replace(/-/g, '');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
export async function downloadNotionUrl(url: string, opts: DlOpts = {}) {
  const [dl, packId] = [opts.download ?? dlDir, parsePackUrl(url)];
  if (packId) {
    const pack = (await fetchNotionPacks(opts)).find((c) => c.id === packId);
    if (!pack) throw D.SKILLS_NOTION_NO_MATCHING_PACKS({ requested: [packId] });
    return dl((await fetchNotionPackDirectory(pack, opts)).url);
  }
  const pageId = parseNotionSkillUrl(url);
  return pageId ? dl((await fetchNotionSkillDirectory(pageId, opts)).url) : null;
}
export async function fetchNotionSkillDirectory(id: string, opts: NtnOpts = {}) {
  const val = await fetchJson(
    [`/v1/ai/skills/${encodeURIComponent(id)}`],
    `Notion skill ${id}`,
    opts.runNtn
  );
  return parseDir(val, 'skill');
}
export async function prepareNotionSkillSource(id: string, opts: DlOpts = {}) {
  const sp = p.spinner();
  sp.start('Fetching Notion skill with ntn…');
  try {
    const [dir, ws] = await Promise.all([
      fetchNotionSkillDirectory(id, opts),
      fetchNotionWorkspaceName(opts),
    ]);
    const { rootDir, tempDir } = await (opts.download ?? dlDir)(dir.url);
    sp.stop(`Downloaded skill from Notion${inWs(ws)}`);
    return { rootDir, tempDir, downloads: [{ url: notionPageUrl(id), rootDir }] };
  } catch (e) {
    sp.stop(pc.red('Failed to prepare Notion skill'));
    throw e;
  }
}
export async function prepareNotionPackSource(opts: PackOpts = {}) {
  const sp = p.spinner();
  sp.start('Fetching Notion packs with ntn…');
  const onLoadErr = (e: unknown) => {
    sp.stop(pc.red('Failed to load Notion packs'));
    throw e;
  };
  const req = Promise.all([fetchNotionPacks(opts), fetchNotionWorkspaceName(opts)]);
  const [packs, ws] = await req.catch(onLoadErr);
  sp.stop(`Found ${pc.green(packs.length)} Notion pack${plural(packs.length)}${inWs(ws)}`);
  if (!packs.length) throw D.SKILLS_NOTION_NO_PACKS();
  const sorted = [...packs].sort((a, b) => a.name.localeCompare(b.name));
  if (opts.list) {
    (console.log(), p.log.step(pc.bold('Available Notion packs')));
    for (const pk of sorted)
      (p.log.message(pc.cyan(pk.name)),
        pk.description && p.log.message(`  ${pc.dim(pk.description)}`));
    return (p.outro(pc.dim('Select a pack by running the command without --list.')), null);
  }
  let selected: NotionPack[];
  if (opts.skill?.length) {
    const wanted = new Set(opts.skill.map(norm));
    const match = (pk: NotionPack) => wanted.has(norm(pk.name)) || wanted.has(pk.id.toLowerCase());
    selected = opts.skill.includes('*') ? packs : packs.filter(match);
    if (!selected.length) throw D.SKILLS_NOTION_NO_MATCHING_PACKS({ requested: opts.skill });
  } else if (opts.yes || !process.stdin.isTTY) selected = packs;
  else {
    const items = sorted.map((value) => ({
      value,
      label: value.name,
      detail: value.description || 'Notion plugin pack',
    }));
    const message = `Select Notion packs to install ${pc.dim('(space to toggle)')}`;
    const res = await searchMultiselect({
      message,
      items,
      required: true,
      maxVisible: 20,
      searchable: false,
      showDetail: true,
      showSelectedSummary: false,
    });
    if (typeof res === 'symbol') return (p.cancel('Selection cancelled'), null);
    selected = res as NotionPack[];
  }
  const note = selected.map((pk) => pc.cyan(pk.name)).join('\n');
  p.note(note, `Selected ${selected.length} Notion pack${plural(selected.length)}`);
  const dir = await mkdtemp(join(tmpdir(), 'skills-notion-'));
  const packsDir = join(dir, 'packs');
  const [dl, discover] = [opts.download ?? dlDir, opts.discover ?? discoverSkills];
  const plugins: Array<{ name: string; source: string; skills: string[] }> = [];
  const downloads: NotionDownloadRoot[] = [];
  let skillCount = 0;
  sp.start('Preparing selected Notion packs…');
  try {
    await mkdir(packsDir, { recursive: true });
    for (const [i, pack] of selected.entries()) {
      let fetched: DownloadedSource | null = null;
      try {
        fetched = await dl((await fetchNotionPackDirectory(pack, opts)).url);
        const skills = await discover(fetched.rootDir, undefined, {
          includeInternal: true,
          fullDepth: true,
        });
        if (!skills.length) throw D.SKILLS_NOTION_PACK_NO_SKILLS();
        const dirName = `pack-${i + 1}-${sanitizeName(pack.name).slice(0, 100)}`;
        const dst = join(packsDir, dirName);
        await cp(fetched.rootDir, dst, { recursive: true, force: false, errorOnExist: true });
        downloads.push({ url: notionPackUrl(pack.id), rootDir: dst });
        const rels = skills.map(
          (sk) => `./${relative(fetched!.rootDir, sk.path).split(sep).join('/') || '.'}`
        );
        (plugins.push({ name: pack.name, source: `./${dirName}`, skills: rels }),
          (skillCount += skills.length));
      } catch (e) {
        const detail = e instanceof Error ? e.message : 'Unknown error';
        throw D.SKILLS_NOTION_PACK_PREPARE_FAILED({ pack: pack.name, detail, cause: e });
      } finally {
        if (fetched) await cleanupTempDir(fetched.tempDir).catch(() => {});
      }
    }
    const mDir = join(dir, '.claude-plugin');
    await mkdir(mDir, { recursive: true });
    const manifest = JSON.stringify({ metadata: { pluginRoot: './packs' }, plugins }, null, 2);
    await writeFile(join(mDir, 'marketplace.json'), `${manifest}\n`, 'utf8');
    const summary = `Prepared ${pc.green(selected.length)} Notion pack${plural(selected.length)} with ${pc.green(skillCount)} skill${plural(skillCount)}`;
    sp.stop(summary);
    return { rootDir: dir, tempDir: dir, packCount: selected.length, skillCount, downloads };
  } catch (e) {
    (sp.stop(pc.red('Failed to prepare Notion packs')), await cleanupTempDir(dir).catch(() => {}));
    throw e;
  }
}
