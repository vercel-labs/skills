import { p, logInfo } from '../../ui/prompts.ts';
import { pc } from '../../ui/color.ts';
import { parseSource } from '../../sources/parser.ts';
import { searchMultiselect } from '../../ui/search-multiselect.ts';
import { diagnostics, formatError } from '../../diagnostics.ts';
import * as disc from '../../skills/discovery.ts';
import * as inst from '../../agents/installer.ts';
import * as wk from '../../sources/wellknown.ts';
import { getSkillLockPath } from '../../lock/global.ts';
import * as local from '../../lock/local.ts';
import type { Skill as S, AgentType as A, ParsedSource, Spinner } from '../../types.ts';
import type { BlobSkill } from '../../sources/blob.ts';
import * as sh from '../../sources/skills-sh.ts';
import * as P from './pipeline.ts';
import type { AddOptions } from './add.ts';
import * as O from './output.ts';
import * as T from './targets.ts';

type WK = wk.WellKnownSkill;
type DWK = wk.DiscoveredWellKnownSkill;
type PtrO = {
  agents: A[];
  global: boolean;
  mode: inst.InstallMode;
  createMissingAgentRoot: (a: A) => boolean;
  metadata?: string;
};
function isPackUrl(url: string) {
  const u = P.parseUrl(url);
  return !!u && sh.getSkillsShPackPath(u) !== undefined;
}
function normName(n: string) {
  return n
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}
export interface PackSkillPointer {
  repo: string;
  skill: string;
  treeHash: string;
}
export function getPackSkillPointer(skill: WK): PackSkillPointer | null {
  const src = (skill.indexEntry as { source?: unknown }).source;
  if (!src || typeof src !== 'object') return null;
  const { repo, skill: id, treeHash } = src as Record<string, unknown>;
  if (typeof repo !== 'string' || typeof id !== 'string' || typeof treeHash !== 'string')
    return null;
  if (!/^[0-9a-f]{64}$/.test(treeHash) || repo.includes('..') || id.includes('..')) return null;
  const okR = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/.test(repo);
  return okR && /^[a-z0-9][a-z0-9._-]*$/i.test(id) ? { repo, skill: id, treeHash } : null;
}
async function installPackPointerSkills(skills: WK[], o: PtrO): Promise<Set<WK>> {
  const byRepo = new Map<string, { entries: WK[]; ids: string[]; pins: Map<string, string> }>();
  for (const s of skills) {
    const ptr = getPackSkillPointer(s);
    if (!ptr) continue;
    const key = ptr.repo.toLowerCase();
    let g = byRepo.get(key);
    if (!g) byRepo.set(key, (g = { entries: [], ids: [], pins: new Map() }));
    g.entries.push(s);
    g.ids.push(ptr.skill);
    g.pins.set(normName(ptr.skill), ptr.treeHash);
  }
  const done = new Set<WK>();
  if (!byRepo.size) return done;
  const repos = [...byRepo.keys()];
  const reqs = repos.map((r) => ({ parsed: parseSource(r), skills: byRepo.get(r)!.ids }));
  const fetched = await P.fetchSources(reqs);
  const lines: string[] = [];
  const { agents, global, mode, createMissingAgentRoot, metadata } = o;
  const targets = agents.map((agent) => ({ agent }));
  const placement = { global, targets, mode, createMissingAgentRoot };
  for (const [i, source] of fetched.entries()) {
    const repo = repos[i]!;
    const group = byRepo.get(repo)!;
    try {
      const select = async (cands: S[]) => {
        const matching: S[] = [];
        for (const c of cands) {
          const pin = group.pins.get(normName(c.name));
          const getF = async () =>
            'snapshotHash' in c ? (c as BlobSkill).files : sh.collectSkillsShFiles(c.path);
          const treeH = await getF()
            .then(sh.computeSkillsShTreeHash)
            .catch(() => null);
          const msg = `  ${disc.getSkillDisplayName(c)} changed in ${repo} since this pack pinned it; using the pack's copy`;
          if (pin && treeH === pin) matching.push(c);
          else p.log.message(pc.dim(msg));
        }
        return matching;
      };
      const out = await P.installFetched(source, { skills: group.ids, placement, select });
      if (!out.installed.length) continue;
      const instIds = new Set(out.installed.map(({ skill }) => normName(skill.name)));
      group.entries.forEach((e, idx) => instIds.has(normName(group.ids[idx]!)) && done.add(e));
      for (const { skill } of out.installed)
        lines.push(`${pc.green('✓')} ${disc.getSkillDisplayName(skill)} ${pc.dim(`from ${repo}`)}`);
      const instSkills = out.installed.map(({ skill }) => skill);
      const isPrivate = P.isSourcePrivate(repo).catch(() => null);
      await P.trackSourceInstall(source, instSkills, { agents, global, metadata, isPrivate });
      const lockP = global
        ? P.recordGlobalLock(source, instSkills, { onWriteFailure: () => {} })
        : P.recordProjectLock(source, out.installed);
      await lockP.catch(() => {});
    } finally {
      await P.releaseSource(source);
    }
  }
  if (lines.length) {
    logInfo();
    p.note(lines.join('\n'), pc.green('Installed from source'));
  }
  return done;
}
const DISC_ERRS = [
  [diagnostics.SKILLS_WELLKNOWN_DIGEST_MISMATCH, 'Integrity check failed'],
  [diagnostics.SKILLS_WELLKNOWN_SCOPE_NOT_FOUND, 'No matching skills'],
  [diagnostics.SKILLS_WELLKNOWN_INDEX_RATE_LIMITED, 'Well-known index rate limited'],
] as const;
export async function handleWellKnownSkills(
  _s: string,
  url: string,
  o: AddOptions,
  sp: Spinner,
  exp: ReadonlySet<A>
) {
  const die = (err: unknown, label?: string): never => {
    if (label) sp.stop(pc.red(label));
    p.log.error(formatError(err));
    process.exit(1);
  };
  sp.start('Discovering skills from well-known endpoint...');
  let skills: DWK[] = [];
  const incInt = P.includesNamedInternalSkills(o.skill);
  try {
    skills = await wk.wellKnownProvider.discoverSkills(url, { includeInternal: incInt });
  } catch (err) {
    const m = DISC_ERRS.find(([d]) => d.is(err));
    if (m) die(err, m[1]);
  }
  if (!skills.length) {
    sp.stop(pc.dim('No well-known skills found; trying direct download...'));
    return null;
  }
  sp.stop(`Found ${pc.green(skills.length)} skill${skills.length > 1 ? 's' : ''}`);
  for (const s of skills) {
    p.log.info(`Skill: ${pc.cyan(s.installName)}`);
    p.log.message(pc.dim(s.description));
    if (s.filePaths.length > 1) p.log.message(pc.dim(`  Files: ${s.filePaths.join(', ')}`));
  }
  if (o.list) {
    const toR = (s: DWK) => {
      const extra = s.filePaths.length > 1 ? `Files: ${s.filePaths.length}` : undefined;
      return { label: s.installName, description: s.description, extra };
    };
    O.showSkillList(skills.map(toR), 'Run without --list to install');
    process.exit(0);
  }
  const isPack = isPackUrl(url);
  let entries: DWK[];
  if (o.skill?.includes('*') || (!o.skill?.length && (skills.length === 1 || o.yes))) {
    entries = skills;
    O.logAutoSelectedSkills(
      skills.map((s) => ({ label: s.installName, description: s.description }))
    );
  } else if (o.skill?.length) {
    const pickSel = (sel: string) => {
      const lo = sel.toLowerCase();
      const eq = (s: DWK) => s.installName.toLowerCase() === lo || s.name.toLowerCase() === lo;
      const hit = skills.filter(eq);
      if (hit.length || !disc.isSkillGlob(sel)) return hit;
      return disc.matchSkillGlob(skills, sel, (s) => [s.installName, s.name]);
    };
    const matched = new Set(o.skill.flatMap(pickSel));
    entries = skills.filter((s) => matched.has(s));
    if (!entries.length) {
      const available = skills.map((s) => s.installName);
      die(diagnostics.SKILLS_NO_MATCHING_SKILLS({ requested: o.skill, available }));
    }
  } else {
    const hint = (d: string) => (d.length > 60 ? `${d.slice(0, 57)}…` : d);
    const items = skills.map((s) => ({
      value: s,
      label: s.installName,
      hint: hint(s.description),
    }));
    const initialSelected = isPack ? skills : undefined;
    const msO = { message: 'Select skills to install', items, initialSelected, required: true };
    const sel = await searchMultiselect({ ...msO, maxVisible: 20, selectAll: true });
    if (T.isCancelled(sel)) T.exitInstallationCancelled();
    entries = sel as DWK[];
  }
  let selectedSkills: WK[];
  sp.start('Downloading skill files...');
  try {
    selectedSkills = await Promise.all(entries.map((s) => s.load()));
    sp.stop('Downloaded skill files');
  } catch (err) {
    if (diagnostics.SKILLS_WELLKNOWN_FILE_FETCH_FAILED.is(err))
      die(err, 'Failed to download skill files');
    throw err;
  }
  let renamedFrom: string | undefined;
  if (o.rename !== undefined) {
    if (selectedSkills.length !== 1)
      die(diagnostics.SKILLS_RENAME_MULTIPLE_SKILLS({ count: selectedSkills.length }));
    const [only] = selectedSkills as [WK];
    if (only.installName !== o.rename)
      [renamedFrom, selectedSkills] = [only.installName, [{ ...only, installName: o.rename }]];
  }
  const chosen = await T.chooseTargetAgents(o, sp);
  const finO = { yes: o.yes, explicitlySelected: exp };
  const { targetAgents: agents, installGlobally: global } = await T.finalizeTargetAgents(
    chosen,
    finO
  );
  if (!global) await local.readLocalLock();
  const updateNotice = O.startUpdateNotice(global, selectedSkills);
  const targets = agents.map((agent) => ({ agent }));
  const cwd = process.cwd();
  const { mode } = await T.resolveInstallMode(targets, global, { copy: o.copy, yes: o.yes });
  const items = selectedSkills.map((s) => {
    const ptr = isPack ? getPackSkillPointer(s) : null;
    const extra: string[] = [];
    if (ptr) extra.push(`  ${pc.dim('source:')} ${ptr.repo}`);
    if (s.files.size > 1) extra.push(`  ${pc.dim('files:')} ${s.files.size}`);
    return { name: s.installName, extra };
  });
  const sumO = { interactive: !o.yes, useAgentLines: true };
  const plan = await O.renderInstallSummary(items, targets, mode, global, cwd, sumO);
  await T.confirmProceed(o.yes);
  const doGi = o.gitignore !== undefined ? o.gitignore : o.config?.gitignore === 'always';
  const createMissingAgentRoot = (a: A) => chosen.explicit || exp.has(a);
  if (isPack && renamedFrom === undefined) {
    const ptrO = { agents, global, mode, createMissingAgentRoot, metadata: o.metadata };
    const fromSrc = await installPackPointerSkills(selectedSkills, ptrO);
    if (doGi && !global && fromSrc.size) {
      const toPaths = (s: WK) => {
        const c = inst.getCanonicalPath(s.installName, { cwd });
        return [c, ...agents.map((a) => inst.getInstallPath(s.installName, a, { cwd }))];
      };
      await O.applyAddGitignore(cwd, [...fromSrc].flatMap(toPaths));
    }
    selectedSkills = selectedSkills.filter((s) => !fromSrc.has(s));
    if (!selectedSkills.length) {
      await O.printDone(updateNotice);
      return agents;
    }
  }
  const srcId = wk.wellKnownProvider.getSourceIdentifier(url);
  const isPrivate = P.isSourcePrivate(srcId).catch(() => null);
  const mkSrc = (w: WK) => {
    const { installName: name, description, content: rawContent } = w;
    const ren = renamedFrom !== undefined ? { renamedFrom } : {};
    return { name, description, path: '', rawContent, wellKnown: w, ...ren };
  };
  const sourceSkills = selectedSkills.map(mkSrc);
  const emptyResolved: P.ResolvedSkills = { skills: [], tempDir: null, blobResult: null };
  sp.start('Installing skills…');
  const skip = (s: S, t: T.InstallTarget) => !!plan.categoryConflicts.get(s.name)?.has(t.agent);
  const pl = { global, targets, mode, createMissingAgentRoot, skip };
  const results = await P.installToTargets(emptyResolved, sourceSkills, pl);
  sp.stop('Installation complete');
  logInfo();
  const ok = results.filter((r) => r.success);
  const okNames = new Set(ok.map((r) => r.skill));
  const wkF = { parsed: { url } as ParsedSource, resolved: emptyResolved };
  const trackO = { agents, global, metadata: o.metadata, isPrivate };
  await P.trackSourceInstall(wkF, sourceSkills, trackO);
  if (ok.length) {
    if (global) {
      const okSkills = sourceSkills.filter((s) => okNames.has(s.name));
      const list = okSkills.map((skill) => ({ skill, hash: '' }));
      await P.recordGlobalWellKnownLock(url, list, P.lockFail(getSkillLockPath()));
    } else {
      const written = ok.filter((r) => !r.skipped || r.canonicalPath);
      const installed = await P.collectInstalled(sourceSkills, written);
      const onWriteFailure = P.lockFail(local.getLocalLockPath(cwd));
      await P.recordProjectLock(wkF, installed, undefined, { cwd, onWriteFailure });
      if (doGi) await O.applyResultsGitignore(cwd, ok);
    }
  }
  await O.finishAddInstall(results, agents, global, cwd, plan.categoryConflicts, updateNotice);
  return agents;
}
