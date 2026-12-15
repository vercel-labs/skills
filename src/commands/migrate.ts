import { cp, lstat, mkdir, readdir, realpath, rename, rm, unlink } from 'fs/promises';
import { join } from 'path';
import { getMigratableLegacySkillsDirs } from '../agents/definitions.ts';
import { findCategoryDirSkills, getCanonicalSkillsDir, isPathSafe } from '../agents/installer.ts';
import type { SkillsConfig } from '../api/types.ts';
import { diagnostics, formatError } from '../diagnostics.ts';
import { readSkillLock } from '../lock/global.ts';
import { readLocalLock } from '../lock/local.ts';
import { findSkillMdFile } from '../skills/discovery.ts';
import { computeSkillFolderHash } from '../skills/hash.ts';
import { sanitizeMetadata, sanitizeName } from '../skills/sanitize.ts';
import { BOLD, CYAN, DIM, pc, RESET, YELLOW } from '../ui/color.ts';
import { shortenPath } from '../ui/format.ts';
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

export type MigrateActionKind = 'move' | 'unlink-symlink' | 'remove-duplicate' | 'remove-legacy';

export type MigrateSkipReason = 'external-symlink' | 'category-dir' | 'untracked' | 'conflict';

export interface MigrateAction {
  kind: MigrateActionKind;
  skill: string;
  from: string;
  to: string;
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
  previousHashes?: ReadonlyMap<string, string>;
  mode?: 'migrate' | 'remove';
}

export interface CleanupLegacyOptions {
  global: boolean;
  cwd?: string;
  lockedNames?: ReadonlySet<string>;
  previousHashes?: ReadonlyMap<string, string>;
  mode?: 'migrate' | 'remove';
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

async function moveDirectory(from: string, to: string): Promise<void> {
  try {
    await rename(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'EXDEV') throw error;
    await cp(from, to, { recursive: true, verbatimSymlinks: true });
    await rm(from, { recursive: true, force: true });
  }
}

/**
 * Scan legacy agent skill directories and build a safe migration plan.
 * Never mutates the filesystem.
 */
export async function planLegacyMigration(
  options: PlanLegacyMigrationOptions
): Promise<MigrationPlan> {
  const cwd = options.cwd ?? process.cwd();
  const isGlobal = options.global;
  const mode = options.mode ?? 'migrate';
  const canonicalDir = getCanonicalSkillsDir(isGlobal, cwd);
  const legacyDirs = getMigratableLegacySkillsDirs(isGlobal, cwd);

  const actions: MigrateAction[] = [];
  const skipped: MigrateSkipped[] = [];

  const realCwd = isGlobal ? null : await realpath(cwd).catch(() => null);
  if (!isGlobal && !realCwd) {
    return { scope: 'project', canonicalDir, actions, skipped };
  }
  const realCanonicalDir = await realpath(canonicalDir).catch(() => null);

  const lockedRaw = options.lockedNames ?? (await readLockedSkillNames(isGlobal, cwd, false));
  const lockedFolderNames = expandFolderNames(lockedRaw);
  const targetFolderNames = options.skillNames ? expandFolderNames(options.skillNames) : null;

  const prevHashesByFolder = new Map<string, string>();
  if (options.previousHashes) {
    for (const [name, hash] of options.previousHashes) {
      prevHashesByFolder.set(name, hash);
      prevHashesByFolder.set(sanitizeName(name), hash);
    }
  }

  const plannedMoves = new Map<string, string>();

  for (const legacyDir of legacyDirs) {
    const dirStat = await lstat(legacyDir).catch(() => null);
    // Reject missing paths and symlinked legacy `skills/` directories.
    if (!dirStat || !dirStat.isDirectory() || dirStat.isSymbolicLink()) continue;

    const realLegacyDir = await realpath(legacyDir).catch(() => null);
    if (!realLegacyDir) continue;
    // Project scope must stay strictly inside realpath(cwd).
    if (!isGlobal && (!isPathSafe(realCwd!, realLegacyDir) || realLegacyDir === realCwd)) {
      continue;
    }
    // Never treat the canonical directory itself as a legacy source.
    if (realCanonicalDir && realLegacyDir === realCanonicalDir) continue;

    const entries = await readdir(legacyDir, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (targetFolderNames && !targetFolderNames.has(entry.name)) continue;

      const entryPath = join(legacyDir, entry.name);
      if (!isPathSafe(legacyDir, entryPath)) continue;

      const entryStat = await lstat(entryPath).catch(() => null);
      if (!entryStat) continue;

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

      // Case 2: real skill directory copy.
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

      if (mode === 'remove') {
        actions.push({
          kind: 'remove-legacy',
          skill: entry.name,
          from: entryPath,
          to: canonicalTarget,
        });
        continue;
      }

      const canonicalStat = await lstat(canonicalTarget).catch(() => null);
      if (!canonicalStat) {
        const firstSource = plannedMoves.get(entry.name);
        if (!firstSource) {
          plannedMoves.set(entry.name, entryPath);
          actions.push({
            kind: 'move',
            skill: entry.name,
            from: entryPath,
            to: canonicalTarget,
          });
        } else {
          const [entryHash, firstHash] = await Promise.all([
            computeSkillFolderHash(entryPath).catch(() => null),
            computeSkillFolderHash(firstSource).catch(() => null),
          ]);
          if (entryHash && firstHash && entryHash === firstHash) {
            actions.push({
              kind: 'remove-duplicate',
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
        continue;
      }

      if (canonicalStat.isDirectory() && !canonicalStat.isSymbolicLink()) {
        const [legacyHash, canonicalHash] = await Promise.all([
          computeSkillFolderHash(entryPath).catch(() => null),
          computeSkillFolderHash(canonicalTarget).catch(() => null),
        ]);
        const prevHash = prevHashesByFolder.get(entry.name);
        if (
          legacyHash &&
          ((canonicalHash && legacyHash === canonicalHash) ||
            (prevHash !== undefined && legacyHash === prevHash))
        ) {
          actions.push({
            kind: 'remove-duplicate',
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
    canonicalDir,
    actions,
    skipped,
  };
}

export async function executeMigrationPlan(plan: MigrationPlan): Promise<MigrationResult> {
  const applied: MigrateAction[] = [];
  const failed: MigrateFailure[] = [];

  let canonicalDirReady = false;

  for (const action of plan.actions) {
    try {
      if (action.kind === 'move') {
        if (!canonicalDirReady) {
          await mkdir(plan.canonicalDir, { recursive: true });
          canonicalDirReady = true;
        }
        await moveDirectory(action.from, action.to);
      } else if (action.kind === 'unlink-symlink') {
        await unlink(action.from);
      } else {
        await rm(action.from, { recursive: true, force: true });
      }
      applied.push(action);
    } catch (error) {
      failed.push({
        action,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return { applied, skipped: plan.skipped, failed };
}

/**
 * Clean up redundant canonical symlinks and locked legacy copies for specific skill names.
 * Used automatically by `skills update` and `skills remove`.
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
    lockedNames: options.lockedNames,
    previousHashes: options.previousHashes,
    mode: options.mode ?? 'migrate',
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
    case 'move':
      return `  ${CYAN}move${RESET}   ${from} ${DIM}→${RESET} ${to}`;
    case 'unlink-symlink':
      return `  ${DIM}unlink${RESET} ${from} ${DIM}(redundant canonical symlink)${RESET}`;
    case 'remove-duplicate':
      return `  ${DIM}dedupe${RESET} ${from} ${DIM}(identical to canonical)${RESET}`;
    case 'remove-legacy':
      return `  ${DIM}remove${RESET} ${from}`;
  }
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
          actions: plan.actions,
          applied: result.applied,
          skipped: result.skipped,
          failed: result.failed,
        },
        null,
        2
      )
    );
    if (result.failed.length > 0) process.exitCode = 1;
    return;
  }

  const conflicts = plan.skipped.filter((s) => s.reason === 'conflict');
  const untracked = plan.skipped.filter((s) => s.reason === 'untracked');
  const externalSymlinks = plan.skipped.filter((s) => s.reason === 'external-symlink');
  const categoryDirs = plan.skipped.filter((s) => s.reason === 'category-dir');

  const scopeLabel = isGlobal ? 'global' : 'project';
  const targetLabel = shortenPath(plan.canonicalDir, cwd);

  if (plan.actions.length === 0) {
    console.log(`${DIM}No ${scopeLabel} legacy skills to migrate into ${targetLabel}.${RESET}`);
    if (conflicts.length > 0) {
      console.log();
      console.log(
        `${YELLOW}Skipped ${conflicts.length} conflict(s) (different content already exists in ${targetLabel}):${RESET}`
      );
      for (const item of conflicts) {
        console.log(`  ${DIM}•${RESET} ${sanitizeMetadata(shortenPath(item.from, cwd))}`);
      }
    }
    if (untracked.length > 0) {
      console.log();
      console.log(
        `${DIM}${untracked.length} untracked legacy skill(s) left untouched. Pass --all to include them.${RESET}`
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

  if (conflicts.length > 0) {
    console.log();
    console.log(`${YELLOW}Skipped ${conflicts.length} conflict(s) (canonical differs):${RESET}`);
    for (const item of conflicts) {
      console.log(`  ${DIM}•${RESET} ${sanitizeMetadata(shortenPath(item.from, cwd))}`);
    }
  }
  if (externalSymlinks.length > 0) {
    console.log(
      `${DIM}Skipped ${externalSymlinks.length} symlink(s) not pointing to ${targetLabel}.${RESET}`
    );
  }
  if (categoryDirs.length > 0) {
    console.log(
      `${DIM}Skipped ${categoryDirs.length} category directory(ies) containing nested skills.${RESET}`
    );
  }
  if (untracked.length > 0) {
    console.log(
      `${DIM}Skipped ${untracked.length} untracked skill(s) (pass --all to include them).${RESET}`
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
      message: `Apply ${plan.actions.length} migration action(s)?`,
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
      `${pc.green('✓')} Migrated ${result.applied.length} legacy skill entry(ies) into ${targetLabel}`
    );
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
