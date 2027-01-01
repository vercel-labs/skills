import { cp, lstat, mkdir, readdir, readFile, readlink, realpath, unlink } from 'fs/promises';
import { homedir } from 'os';
import { dirname, join, relative, resolve, sep } from 'path';
import { getMigratableLegacySkillsDirs } from '../agents/definitions.ts';
import { findCategoryDirSkills, getCanonicalSkillsDir, isPathSafe } from '../agents/installer.ts';
import type { SkillsConfig } from '../api/types.ts';
import { diagnostics, formatError } from '../diagnostics.ts';
import { readSkillLock } from '../lock/global.ts';
import { readLocalLock } from '../lock/local.ts';
import { findSkillMdFile } from '../skills/discovery.ts';
import { sanitizeMetadata, sanitizeName } from '../skills/sanitize.ts';
import { BOLD, CYAN, DIM, pc, RESET, YELLOW } from '../ui/color.ts';
import { pluralize, shortenPath } from '../ui/format.ts';
import { p } from '../ui/prompts.ts';
import { isCI } from '../utils/ci.ts';
import { verifyCliArgs } from './args.ts';

export interface MigrateOptions {
  global?: boolean;
  dryRun?: boolean;
  yes?: boolean;
  all?: boolean;
  json?: boolean;
}

export type MigrateActionKind = 'copy' | 'unlink-symlink';

export type MigrateSkipReason =
  | 'external-symlink'
  | 'category-dir'
  | 'untracked'
  | 'duplicate'
  | 'conflict'
  | 'unsafe-destination';

export interface SourceIdentity {
  dev: number;
  ino: number;
}

export interface MigrateAction {
  kind: MigrateActionKind;
  skill: string;
  from: string;
  to: string;
  sourceIdentity?: SourceIdentity;
}

export interface MigrateSkipped {
  reason: MigrateSkipReason;
  skill: string;
  from: string;
  to?: string;
}

export interface MigrateFailure {
  action: MigrateAction;
  error: string;
}

export interface MigrationPlan {
  scope: 'global' | 'project';
  boundaryRoot: string;
  canonicalDir: string;
  actions: MigrateAction[];
  skipped: MigrateSkipped[];
}

export interface MigrationResult {
  applied: MigrateAction[];
  skipped: MigrateSkipped[];
  failed: MigrateFailure[];
}

export interface PlanLegacyMigrationOptions {
  global: boolean;
  cwd?: string;
  all?: boolean;
  skillNames?: readonly string[];
  lockedNames?: ReadonlySet<string>;
  /** Only unlink redundant canonical symlinks (skip directory copies). */
  symlinksOnly?: boolean;
}

export interface CleanupLegacyOptions {
  global: boolean;
  cwd?: string;
}

export function parseMigrateOptions(args: string[]): MigrateOptions {
  const { values } = verifyCliArgs(args, {
    global: { type: 'boolean', short: 'g' },
    'dry-run': { type: 'boolean' },
    yes: { type: 'boolean', short: 'y' },
    all: { type: 'boolean' },
    json: { type: 'boolean' },
  });
  return {
    global: values.global,
    dryRun: values['dry-run'],
    yes: values.yes,
    all: values.all,
    json: values.json,
  };
}

async function readLockedSkillNames(
  isGlobal: boolean,
  cwd: string,
  warnOnInvalid = true
): Promise<Set<string>> {
  try {
    const lock = isGlobal ? await readSkillLock() : await readLocalLock(cwd);
    return new Set(Object.keys(lock.skills));
  } catch (error) {
    if (
      !diagnostics.SKILLS_INVALID_LOCAL_LOCK.is(error) &&
      !diagnostics.SKILLS_INVALID_GLOBAL_LOCK.is(error)
    ) {
      throw error;
    }
    if (warnOnInvalid) {
      console.error(`${YELLOW}Warning: ${formatError(error)}${RESET}`);
    }
    return new Set();
  }
}

function expandFolderNames(names: Iterable<string>): Set<string> {
  const expanded = new Set<string>();
  for (const name of names) {
    expanded.add(name);
    expanded.add(sanitizeName(name));
  }
  return expanded;
}

type DestinationValidation =
  | { ok: true; realBoundary: string; realCanonicalDir: string | null }
  | { ok: false; reason: string };

type AncestorValidation =
  { ok: true; realBoundary: string; realTarget: string } | { ok: false; reason: string };

/**
 * Validate that every existing segment from `boundaryRoot` to `canonicalDir` is a real
 * non-symlink directory and that the nearest existing ancestor resolves inside `boundaryRoot`.
 */
export async function validateCanonicalDestination(
  canonicalDir: string,
  boundaryRoot: string
): Promise<DestinationValidation> {
  const resolvedBoundary = resolve(boundaryRoot);
  const resolvedCanonical = resolve(canonicalDir);

  if (!isPathSafe(resolvedBoundary, resolvedCanonical)) {
    return { ok: false, reason: 'canonical destination is outside the boundary root' };
  }

  const realBoundary = await realpath(resolvedBoundary).catch(() => null);
  if (!realBoundary) {
    return { ok: false, reason: 'boundary root does not exist' };
  }

  const rel = relative(resolvedBoundary, resolvedCanonical);
  const segments = rel ? rel.split(sep).filter(Boolean) : [];
  let current = resolvedBoundary;
  let nearestExisting = resolvedBoundary;

  for (const segment of segments) {
    current = join(current, segment);
    const stat = await lstat(current).catch(() => null);
    if (!stat) break;
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return {
        ok: false,
        reason: `canonical path segment is a symlink or non-directory: ${current}`,
      };
    }
    nearestExisting = current;
  }

  const realAncestor = await realpath(nearestExisting).catch(() => null);
  if (!realAncestor || !isPathSafe(realBoundary, realAncestor)) {
    return { ok: false, reason: 'canonical destination resolves outside the boundary root' };
  }

  return {
    ok: true,
    realBoundary,
    realCanonicalDir: nearestExisting === resolvedCanonical ? realAncestor : null,
  };
}

/**
 * Validate that every directory segment from `boundaryRoot` down to `targetDir` is a real
 * non-symlink directory and resolves inside `realpath(boundaryRoot)` (when inside boundary or
 * when `requireInsideBoundary` is true, as in project scope).
 */
export async function validateNoSymlinkAncestors(
  targetDir: string,
  boundaryRoot: string,
  requireInsideBoundary: boolean
): Promise<AncestorValidation> {
  const resolvedBoundary = resolve(boundaryRoot);
  const resolvedTarget = resolve(targetDir);

  const realBoundary = await realpath(resolvedBoundary).catch(() => null);
  if (!realBoundary) {
    return { ok: false, reason: 'boundary root does not exist' };
  }

  const insideBoundary = isPathSafe(resolvedBoundary, resolvedTarget);
  if (!insideBoundary) {
    if (requireInsideBoundary) {
      return { ok: false, reason: `source path is outside boundary root: ${resolvedTarget}` };
    }
    // Global env-configured directories (e.g. XDG_CONFIG_HOME / GROK_HOME) may sit outside homedir.
    // Still verify the target dir and its immediate parent are real non-symlink directories.
    for (const candidate of [dirname(resolvedTarget), resolvedTarget]) {
      const stat = await lstat(candidate).catch(() => null);
      if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
        return {
          ok: false,
          reason: `source ancestor is a symlink or non-directory: ${candidate}`,
        };
      }
    }
    const realTarget = await realpath(resolvedTarget).catch(() => null);
    if (!realTarget) {
      return { ok: false, reason: `source directory does not exist: ${resolvedTarget}` };
    }
    return { ok: true, realBoundary, realTarget };
  }

  const rel = relative(resolvedBoundary, resolvedTarget);
  const segments = rel ? rel.split(sep).filter(Boolean) : [];
  let current = resolvedBoundary;

  for (const segment of segments) {
    current = join(current, segment);
    const stat = await lstat(current).catch(() => null);
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
      return {
        ok: false,
        reason: `source ancestor is a symlink or non-directory: ${current}`,
      };
    }
  }

  const realTarget = await realpath(resolvedTarget).catch(() => null);
  if (!realTarget || !isPathSafe(realBoundary, realTarget)) {
    return {
      ok: false,
      reason: `source path resolves outside boundary root: ${resolvedTarget}`,
    };
  }
  if (requireInsideBoundary && realTarget === realBoundary) {
    return { ok: false, reason: 'source directory cannot be the boundary root itself' };
  }

  return { ok: true, realBoundary, realTarget };
}

/**
 * Strict byte-for-byte recursive equality check between two real directories (zero exclusions).
 * Returns false on any extra file, dotfile, empty dir, type mismatch, symlink target mismatch,
 * special file (FIFO/socket/device), or I/O error.
 */
export async function directoriesMatchExact(dirA: string, dirB: string): Promise<boolean> {
  try {
    const [statA, statB] = await Promise.all([lstat(dirA), lstat(dirB)]);
    if (
      statA.isSymbolicLink() ||
      statB.isSymbolicLink() ||
      !statA.isDirectory() ||
      !statB.isDirectory()
    ) {
      return false;
    }

    const [entriesA, entriesB] = await Promise.all([
      readdir(dirA, { withFileTypes: true }),
      readdir(dirB, { withFileTypes: true }),
    ]);
    if (entriesA.length !== entriesB.length) return false;

    const byName = (a: { name: string }, b: { name: string }) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    entriesA.sort(byName);
    entriesB.sort(byName);

    for (let i = 0; i < entriesA.length; i++) {
      const name = entriesA[i]!.name;
      if (name !== entriesB[i]!.name) return false;

      const pathA = join(dirA, name);
      const pathB = join(dirB, name);
      const [childA, childB] = await Promise.all([lstat(pathA), lstat(pathB)]);

      if (childA.isSymbolicLink() || childB.isSymbolicLink()) {
        if (!childA.isSymbolicLink() || !childB.isSymbolicLink()) return false;
        const [targetA, targetB] = await Promise.all([readlink(pathA), readlink(pathB)]);
        if (targetA !== targetB) return false;
        continue;
      }

      if (childA.isDirectory() || childB.isDirectory()) {
        if (!childA.isDirectory() || !childB.isDirectory()) return false;
        if (!(await directoriesMatchExact(pathA, pathB))) return false;
        continue;
      }

      if (childA.isFile() && childB.isFile()) {
        if (childA.size !== childB.size) return false;
        const [bufA, bufB] = await Promise.all([readFile(pathA), readFile(pathB)]);
        if (!bufA.equals(bufB)) return false;
        continue;
      }

      // Reject special files (FIFOs, sockets, devices).
      return false;
    }

    return true;
  } catch {
    return false;
  }
}

/**
 * Scan legacy agent skill directories and build a safe, non-destructive migration plan.
 * Copies missing skills into `.agents/skills` (keeping originals intact) and unlinks redundant
 * symlinks pointing to `.agents/skills`. Never mutates the filesystem.
 */
export async function planLegacyMigration(
  options: PlanLegacyMigrationOptions
): Promise<MigrationPlan> {
  const cwd = options.cwd ?? process.cwd();
  const isGlobal = options.global;
  const boundaryRoot = isGlobal ? homedir() : cwd;
  const canonicalDir = getCanonicalSkillsDir(isGlobal, cwd);
  const legacyDirs = getMigratableLegacySkillsDirs(isGlobal, cwd);

  const actions: MigrateAction[] = [];
  const skipped: MigrateSkipped[] = [];

  const destCheck = await validateCanonicalDestination(canonicalDir, boundaryRoot);
  if (!destCheck.ok) {
    skipped.push({ reason: 'unsafe-destination', skill: '', from: canonicalDir });
    return {
      scope: isGlobal ? 'global' : 'project',
      boundaryRoot,
      canonicalDir,
      actions,
      skipped,
    };
  }

  const realCwd = isGlobal ? null : destCheck.realBoundary;
  const realCanonicalDir = destCheck.realCanonicalDir;

  const lockedFolderNames = options.symlinksOnly
    ? new Set<string>()
    : expandFolderNames(options.lockedNames ?? (await readLockedSkillNames(isGlobal, cwd, false)));
  const targetFolderNames = options.skillNames ? expandFolderNames(options.skillNames) : null;

  const plannedCopies = new Map<string, string>();

  for (const legacyDir of legacyDirs) {
    const ancestorCheck = await validateNoSymlinkAncestors(legacyDir, boundaryRoot, !isGlobal);
    if (!ancestorCheck.ok) continue;

    // Never treat the canonical directory itself as a legacy source.
    if (realCanonicalDir && ancestorCheck.realTarget === realCanonicalDir) continue;

    const entries = await readdir(legacyDir, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (targetFolderNames && !targetFolderNames.has(entry.name)) continue;

      const entryPath = join(legacyDir, entry.name);
      if (!isPathSafe(legacyDir, entryPath)) continue;

      const entryStat = await lstat(entryPath).catch(() => null);
      if (!entryStat) continue;

      const sourceIdentity: SourceIdentity = { dev: entryStat.dev, ino: entryStat.ino };
      const canonicalTarget = join(canonicalDir, entry.name);

      // Case 1: symlink entry. Only unlink when it resolves directly to the canonical target.
      if (entryStat.isSymbolicLink()) {
        const [realCanonicalTarget, realEntryTarget] = await Promise.all([
          realpath(canonicalTarget).catch(() => null),
          realpath(entryPath).catch(() => null),
        ]);
        if (realCanonicalTarget && realEntryTarget && realEntryTarget === realCanonicalTarget) {
          actions.push({
            kind: 'unlink-symlink',
            skill: entry.name,
            from: entryPath,
            to: canonicalTarget,
            sourceIdentity,
          });
        } else {
          skipped.push({
            reason: 'external-symlink',
            skill: entry.name,
            from: entryPath,
          });
        }
        continue;
      }

      if (options.symlinksOnly) continue;

      // Case 2: real skill directory copy (non-destructive; never deletes legacy directories).
      if (!entryStat.isDirectory()) continue;

      const realEntryPath = await realpath(entryPath).catch(() => null);
      if (!realEntryPath) continue;
      if (!isGlobal && !isPathSafe(realCwd!, realEntryPath)) continue;

      if ((await findCategoryDirSkills(entryPath)).length > 0) {
        skipped.push({ reason: 'category-dir', skill: entry.name, from: entryPath });
        continue;
      }

      const skillMdPath = await findSkillMdFile(entryPath);
      if (!skillMdPath) continue;
      const skillMdStat = await lstat(skillMdPath).catch(() => null);
      if (!skillMdStat || !skillMdStat.isFile() || skillMdStat.isSymbolicLink()) continue;
      const realSkillMd = await realpath(skillMdPath).catch(() => null);
      if (!realSkillMd || !isPathSafe(realEntryPath, realSkillMd)) continue;

      const isLocked = lockedFolderNames.has(entry.name);
      if (!isLocked && !options.all) {
        skipped.push({ reason: 'untracked', skill: entry.name, from: entryPath });
        continue;
      }

      const canonicalStat = await lstat(canonicalTarget).catch(() => null);

      if (!canonicalStat) {
        const firstSource = plannedCopies.get(entry.name);
        if (!firstSource) {
          plannedCopies.set(entry.name, entryPath);
          actions.push({
            kind: 'copy',
            skill: entry.name,
            from: entryPath,
            to: canonicalTarget,
            sourceIdentity,
          });
        } else {
          skipped.push({
            reason: (await directoriesMatchExact(entryPath, firstSource))
              ? 'duplicate'
              : 'conflict',
            skill: entry.name,
            from: entryPath,
            to: canonicalTarget,
          });
        }
        continue;
      }

      if (canonicalStat.isDirectory() && !canonicalStat.isSymbolicLink()) {
        skipped.push({
          reason: (await directoriesMatchExact(entryPath, canonicalTarget))
            ? 'duplicate'
            : 'conflict',
          skill: entry.name,
          from: entryPath,
          to: canonicalTarget,
        });
      } else {
        skipped.push({
          reason: 'conflict',
          skill: entry.name,
          from: entryPath,
          to: canonicalTarget,
        });
      }
    }
  }

  return {
    scope: isGlobal ? 'global' : 'project',
    boundaryRoot,
    canonicalDir,
    actions,
    skipped,
  };
}

export async function executeMigrationPlan(plan: MigrationPlan): Promise<MigrationResult> {
  const applied: MigrateAction[] = [];
  const skipped: MigrateSkipped[] = [...plan.skipped];
  const failed: MigrateFailure[] = [];

  const requireInsideBoundary = plan.scope === 'project';
  const destCheck = await validateCanonicalDestination(plan.canonicalDir, plan.boundaryRoot);
  if (!destCheck.ok) {
    for (const action of plan.actions) {
      failed.push({ action, error: destCheck.reason });
    }
    return { applied, skipped, failed };
  }

  let canonicalDirReady = false;

  for (const action of plan.actions) {
    try {
      // Revalidate canonical destination and source ancestry before every filesystem operation.
      const recheckDest = await validateCanonicalDestination(plan.canonicalDir, plan.boundaryRoot);
      if (!recheckDest.ok) {
        throw new Error(recheckDest.reason);
      }

      const sourceParent = dirname(action.from);
      const sourceAncestors = await validateNoSymlinkAncestors(
        sourceParent,
        plan.boundaryRoot,
        requireInsideBoundary
      );
      if (!sourceAncestors.ok) {
        throw new Error(sourceAncestors.reason);
      }
      if (
        recheckDest.realCanonicalDir &&
        sourceAncestors.realTarget === recheckDest.realCanonicalDir
      ) {
        throw new Error('migration source parent resolves to the canonical directory');
      }

      const sourceStat = await lstat(action.from);
      if (
        action.sourceIdentity &&
        (sourceStat.dev !== action.sourceIdentity.dev ||
          sourceStat.ino !== action.sourceIdentity.ino)
      ) {
        throw new Error('migration source identity changed after planning');
      }

      if (action.kind === 'copy') {
        if (sourceStat.isSymbolicLink() || !sourceStat.isDirectory()) {
          throw new Error('migration source is no longer a real directory');
        }
        const realFrom = await realpath(action.from);
        if (requireInsideBoundary && !isPathSafe(sourceAncestors.realBoundary, realFrom)) {
          throw new Error('migration source resolves outside the boundary root');
        }
        if (recheckDest.realCanonicalDir && realFrom === recheckDest.realCanonicalDir) {
          throw new Error('migration source resolves to the canonical directory');
        }

        if (!isPathSafe(plan.canonicalDir, action.to) || action.to === plan.canonicalDir) {
          throw new Error('canonical target escapes canonical skills directory');
        }
        if (!canonicalDirReady) {
          await mkdir(plan.canonicalDir, { recursive: true });
          canonicalDirReady = true;
        }
        const realDestParent = await realpath(dirname(action.to));
        if (!isPathSafe(recheckDest.realBoundary, realDestParent)) {
          throw new Error('canonical destination parent resolves outside the boundary root');
        }
        const existingTarget = await lstat(action.to).catch(() => null);
        if (existingTarget) {
          throw new Error('canonical target already exists');
        }
        await cp(action.from, action.to, {
          recursive: true,
          verbatimSymlinks: true,
          errorOnExist: true,
          force: false,
        });
      } else {
        // `unlink-symlink`
        if (!sourceStat.isSymbolicLink()) {
          throw new Error('migration symlink source is no longer a symlink');
        }
        if (!isPathSafe(plan.canonicalDir, action.to) || action.to === plan.canonicalDir) {
          throw new Error('canonical target escapes canonical skills directory');
        }
        const realCanonicalDir = await realpath(plan.canonicalDir).catch(() => null);
        const [realCanonicalTarget, realEntryTarget] = await Promise.all([
          realpath(action.to).catch(() => null),
          realpath(action.from).catch(() => null),
        ]);
        if (
          !realCanonicalDir ||
          !realCanonicalTarget ||
          !realEntryTarget ||
          !isPathSafe(realCanonicalDir, realCanonicalTarget) ||
          realEntryTarget !== realCanonicalTarget
        ) {
          throw new Error('symlink no longer points to the canonical skill');
        }
        await unlink(action.from);
      }

      applied.push(action);
    } catch (error) {
      failed.push({
        action,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return { applied, skipped, failed };
}

/**
 * Unlink redundant canonical symlinks in legacy agent directories for specific skill names.
 * Non-destructive: never deletes legacy skill directories. Used by `skills update` and `skills remove`.
 */
export async function cleanupLegacySkillDirs(
  skillNames: readonly string[],
  options: CleanupLegacyOptions
): Promise<MigrationResult> {
  if (skillNames.length === 0) {
    return { applied: [], skipped: [], failed: [] };
  }

  const plan = await planLegacyMigration({
    global: options.global,
    cwd: options.cwd,
    skillNames,
    symlinksOnly: true,
  });
  if (plan.actions.length === 0) {
    return { applied: [], skipped: plan.skipped, failed: [] };
  }
  return executeMigrationPlan(plan);
}

function formatActionLine(action: MigrateAction, cwd: string): string {
  const from = sanitizeMetadata(shortenPath(action.from, cwd));
  const to = sanitizeMetadata(shortenPath(action.to, cwd));
  switch (action.kind) {
    case 'copy':
      return `  ${CYAN}copy${RESET}   ${from} ${DIM}→${RESET} ${to}`;
    case 'unlink-symlink':
      return `  ${DIM}unlink${RESET} ${from} ${DIM}(redundant canonical symlink)${RESET}`;
  }
}

function toJsonAction({ kind, skill, from, to }: MigrateAction) {
  return { kind, skill, from, to };
}

export async function runMigrate(args: string[], config?: SkillsConfig): Promise<void> {
  const options = parseMigrateOptions(args);
  const cwd = process.cwd();
  const isGlobal = options.global ?? config?.scope === 'global';

  const lockedNames = await readLockedSkillNames(isGlobal, cwd, !options.json);
  const plan = await planLegacyMigration({
    global: isGlobal,
    cwd,
    all: options.all,
    lockedNames,
  });

  if (options.json) {
    const result = options.dryRun
      ? { applied: [], skipped: plan.skipped, failed: [] }
      : await executeMigrationPlan(plan);
    console.log(
      JSON.stringify(
        {
          scope: plan.scope,
          dryRun: Boolean(options.dryRun),
          canonicalDir: plan.canonicalDir,
          actions: plan.actions.map(toJsonAction),
          applied: result.applied.map(toJsonAction),
          skipped: result.skipped,
          failed: result.failed.map((f) => ({ action: toJsonAction(f.action), error: f.error })),
        },
        null,
        2
      )
    );
    if (result.failed.length > 0) process.exitCode = 1;
    return;
  }

  const unsafeDest = plan.skipped.filter((s) => s.reason === 'unsafe-destination');
  const duplicates = plan.skipped.filter((s) => s.reason === 'duplicate');
  const conflicts = plan.skipped.filter((s) => s.reason === 'conflict');
  const untracked = plan.skipped.filter((s) => s.reason === 'untracked');
  const externalSymlinks = plan.skipped.filter((s) => s.reason === 'external-symlink');
  const categoryDirs = plan.skipped.filter((s) => s.reason === 'category-dir');

  const scopeLabel = isGlobal ? 'global' : 'project';
  const targetLabel = shortenPath(plan.canonicalDir, cwd);

  if (unsafeDest.length > 0) {
    console.error(
      `${YELLOW}Skipped migration: ${sanitizeMetadata(targetLabel)} contains a symlink or resolves outside the ${scopeLabel} directory.${RESET}`
    );
    process.exitCode = 1;
    return;
  }

  if (plan.actions.length === 0) {
    console.log(`${DIM}No ${scopeLabel} legacy skills to migrate into ${targetLabel}.${RESET}`);
    if (duplicates.length > 0) {
      console.log();
      console.log(
        `${DIM}${pluralize(duplicates.length, 'legacy copy', 'legacy copies')} already match ${targetLabel} (left in place; safe to remove manually):${RESET}`
      );
      for (const item of duplicates) {
        console.log(`  ${DIM}•${RESET} ${sanitizeMetadata(shortenPath(item.from, cwd))}`);
      }
    }
    if (conflicts.length > 0) {
      console.log();
      console.log(
        `${YELLOW}Skipped ${pluralize(conflicts.length, 'conflict')} (different content already exists in ${targetLabel}):${RESET}`
      );
      for (const item of conflicts) {
        console.log(`  ${DIM}•${RESET} ${sanitizeMetadata(shortenPath(item.from, cwd))}`);
      }
    }
    if (untracked.length > 0) {
      console.log();
      console.log(
        `${DIM}${pluralize(untracked.length, 'untracked legacy skill')} left untouched. Pass --all to include them.${RESET}`
      );
    }
    return;
  }

  console.log();
  console.log(
    `${BOLD}Planned ${scopeLabel} migration to ${CYAN}${targetLabel}${RESET}${BOLD}:${RESET}`
  );
  console.log();
  for (const action of plan.actions) {
    console.log(formatActionLine(action, cwd));
  }

  if (duplicates.length > 0) {
    console.log();
    console.log(
      `${DIM}${pluralize(duplicates.length, 'legacy copy', 'legacy copies')} already match ${targetLabel} (left in place; safe to remove manually):${RESET}`
    );
    for (const item of duplicates) {
      console.log(`  ${DIM}•${RESET} ${sanitizeMetadata(shortenPath(item.from, cwd))}`);
    }
  }
  if (conflicts.length > 0) {
    console.log();
    console.log(
      `${YELLOW}Skipped ${pluralize(conflicts.length, 'conflict')} (canonical differs):${RESET}`
    );
    for (const item of conflicts) {
      console.log(`  ${DIM}•${RESET} ${sanitizeMetadata(shortenPath(item.from, cwd))}`);
    }
  }
  if (externalSymlinks.length > 0) {
    console.log(
      `${DIM}Skipped ${pluralize(externalSymlinks.length, 'symlink')} not pointing to ${targetLabel}.${RESET}`
    );
  }
  if (categoryDirs.length > 0) {
    console.log(
      `${DIM}Skipped ${pluralize(categoryDirs.length, 'category directory', 'category directories')} containing nested skills.${RESET}`
    );
  }
  if (untracked.length > 0) {
    console.log(
      `${DIM}Skipped ${pluralize(untracked.length, 'untracked skill')} (pass --all to include them).${RESET}`
    );
  }

  console.log();

  if (options.dryRun) {
    console.log(`${DIM}Dry run complete. No files were changed.${RESET}`);
    return;
  }

  const shouldPrompt = !options.yes && !isCI();
  if (shouldPrompt) {
    const confirmed = await p.confirm({
      message: `Apply ${pluralize(plan.actions.length, 'migration action')}?`,
      initialValue: true,
    });
    if (p.isCancel(confirmed) || !confirmed) {
      p.cancel('Migration cancelled');
      return;
    }
  }

  const result = await executeMigrationPlan(plan);
  if (result.applied.length > 0) {
    console.log(
      `${pc.green('✓')} Migrated ${pluralize(result.applied.length, 'legacy skill entry', 'legacy skill entries')} into ${targetLabel}`
    );
    if (result.applied.some((action) => action.kind === 'copy')) {
      console.log(
        `${DIM}Original legacy folders were kept in place and can be removed manually once verified.${RESET}`
      );
    }
  }
  if (result.failed.length > 0) {
    for (const failure of result.failed) {
      console.error(
        `  ${YELLOW}✗${RESET} Failed ${sanitizeMetadata(shortenPath(failure.action.from, cwd))}: ${sanitizeMetadata(failure.error)}`
      );
    }
    process.exitCode = 1;
  }
}
