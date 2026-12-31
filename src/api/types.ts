/** Hand-written public API types guarded by `__snapshots__/tsnapi`; never alias internal types. */

import type { Diagnostic } from 'nostics';
import type { DiagnosticCode } from '../diagnostics.ts';

export type { Diagnostic, DiagnosticCode };

/** Install target: project (`cwd`) or user home. */
export type Scope = 'project' | 'global';

/** Placement mode. `auto` symlinks from one shared copy across distinct agent dirs, otherwise copies. */
export type InstallMode = 'auto' | 'symlink' | 'copy';

/** Skill source kind (`node_modules` appears only for `skills sync` lock entries). */
export type SourceType =
  'github' | 'gitlab' | 'git' | 'local' | 'well-known' | 'download' | 'node_modules';

/** `.gitignore` management mode for project-scoped skills. */
export type GitignoreMode = 'auto' | 'always' | false;

export interface AuditConfig {
  /** @default true */
  enabled?: boolean;
  /** Sources (`owner/repo` or `owner/repo@skill`) exempt from audit warnings. */
  exclude?: readonly string[];
}

export interface GitConfig {
  /** `same-host` skips cross-host submodules (`SKILLS_SUBMODULE_OTHER_HOST`); `all` clones any host. Global-only in YAML. @default 'same-host' */
  submodules?: 'same-host' | 'all';
  /** Minimum age of a Git checkout in whole minutes. Global-only in YAML. @default 0 */
  minimumAge?: number;
  /** Require a GitHub-verified commit. Defaults to true when minimumAge is positive. */
  verifiedOnly?: boolean;
}

export interface WellKnownConfig {
  /** Max `index.json` size: size string (`B`..`GiB`) or positive byte integer, up to `64MiB`. @default '1MiB' */
  maxIndexSize?: string | number;
}

export type ConfigValueSource = 'local' | 'global' | 'env' | 'file' | 'default';

/** Shared config settings overridable per call. */
export interface InstallSettings {
  /** @default 'project' */
  scope?: Scope;
  /** @default 'auto' */
  mode?: InstallMode;
  /** Update project or global lock file. @default true */
  lockfile?: boolean;
  /** `.gitignore` mode (`true` aliases `'auto'`). @default 'auto' */
  gitignore?: 'auto' | 'always' | boolean;
  /** Security audit toggle or `{ enabled, exclude }` config. @default true */
  audit?: boolean | AuditConfig;
  /** Search outside standard skill container directories. @default false */
  fullDepth?: boolean;
  /** Include `metadata.internal` skills. @default false */
  includeInternal?: boolean;
  /** Skill names or globs to skip on install. @default [] */
  exclude?: readonly string[];
  /** Duplicate skill-name policy: `first` keeps first match; `error` throws `SKILLS_DUPLICATE_SKILL_NAME` before writing. @default 'first' */
  duplicates?: 'first' | 'error';
  /** Symlink policy: `follow` copies safe links and warns on unsafe ones; `reject` throws `SKILLS_SKILL_CONTAINS_SYMLINKS`. @default 'follow' */
  symlinks?: 'follow' | 'reject';
  /** Global-only in YAML config files. */
  git?: GitConfig;
  wellKnown?: WellKnownConfig;
}

/** Target agent allowlist, blocklist, and fallback defaults. */
export interface AgentsConfig {
  /** Allowed target agents. */
  include?: readonly string[];
  /** Blocked target agents. */
  exclude?: readonly string[];
  /** Default targets when a call omits `agents`. */
  default?: readonly string[];
}

/** JSON-serializable settings matching `skills.config.yaml`. Pass via `options.config` (operational APIs never read disk config). */
export interface SkillsConfig extends InstallSettings {
  agents?: AgentsConfig;
  /** Send anonymous telemetry (`DISABLE_TELEMETRY` / `DO_NOT_TRACK` always disable it). @default true */
  telemetry?: boolean;
}

export interface LoadConfigOptions {
  /** Project directory for `skills.config.yaml`. @default process.cwd() */
  cwd?: string;
  /** Load `skills.config.yaml`. @default true */
  local?: boolean;
  /** Load `$XDG_CONFIG_HOME/skills/config.yaml`. @default true */
  global?: boolean;
  /** Load one YAML config file instead of local/global discovery. */
  path?: string;
  /** Apply env overrides (`DISABLE_TELEMETRY`, `DO_NOT_TRACK`, `INSTALL_INTERNAL_SKILLS`, `SKILLS_CONFIG`, `SKILLS_NO_CONFIG`). @default true */
  env?: boolean;
  /** Handler for non-fatal config warnings; omitted discards them. */
  onWarning?: WarningHandler;
}

export interface LoadConfigResult {
  readonly config: SkillsConfig;
  /** Loaded config file paths. */
  readonly sources: {
    readonly local?: string;
    readonly global?: string;
    readonly file?: string;
  };
  /** Origin of each resolved config key. */
  readonly origins: Readonly<Record<string, ConfigValueSource>>;
}

export type ProgressEvent =
  | { readonly type: 'resolve:start'; readonly source: string }
  | { readonly type: 'resolve:done'; readonly source: SourceInfo; readonly skills: number }
  | { readonly type: 'install:start'; readonly skills: number; readonly agents: number }
  | { readonly type: 'install:done'; readonly installed: number; readonly failed: number };

export type ProgressHandler = (event: ProgressEvent) => void;

/** Receives non-fatal warning diagnostics (`SKILLS_SKILL_SKIPPED`, symlink warnings, `SKILLS_SUBMODULE_OTHER_HOST`). */
export type WarningHandler = (warning: Diagnostic<unknown>) => void;

/** Runtime-only options shared by every operation. */
export interface BaseOptions {
  /** Project directory. @default process.cwd() */
  cwd?: string;
  /** Checked between steps to cancel the operation. */
  signal?: AbortSignal;
  onProgress?: ProgressHandler;
  /** Handler for non-fatal warnings; omitted discards them. */
  onWarning?: WarningHandler;
  /** Shared settings (overridden by call options). */
  config?: SkillsConfig;
}

export interface SearchOptions extends BaseOptions {
  /** Filter results to this GitHub owner. */
  owner?: string;
  /** @default 10 */
  limit?: number;
}

export interface SearchResult {
  readonly skills: readonly SkillSearchHit[];
}

export interface SkillSearchHit {
  readonly name: string;
  /** Install source such as `owner/repo@skill` or `https://example.com#@skill` for `resolveSource` / `installSkills`. */
  readonly source: string;
  /** `exact` matches every query term and sorts before `partial`. */
  readonly match: 'exact' | 'partial';
  readonly installs?: number;
  /** Skill page on skills.sh. */
  readonly url?: string;
}

export interface AgentInfo {
  /** Agent id for `agents` options (e.g. `claude-code`, or `universal` for `.agents/skills`). */
  readonly id: string;
  readonly name: string;
  /** Skills directory relative to the project root. */
  readonly projectSkillsDir: string;
  /** Global skills directory, or `null` for project-only agents. */
  readonly globalSkillsDir: string | null;
  /** Reads the shared `.agents/skills` directory. */
  readonly universal: boolean;
}

export interface DetectAgentsResult {
  /** Installed agents allowed by `config.agents`. */
  readonly agents: readonly AgentInfo[];
}

export interface SourceInfo {
  readonly input: string;
  readonly type: SourceType;
  /** Repo/download URL, or absolute path for local sources. */
  readonly url: string;
  readonly ref?: string;
  /** Checked-out commit SHA for cloned git sources (absent on GitHub fast path without `ref`). */
  readonly commit?: string;
  readonly subpath?: string;
}

export interface SkillInfo {
  readonly name: string;
  readonly description: string;
  /** Skill folder relative to source root (`/`-separated, `.` at root; absent for well-known). */
  readonly path?: string;
  /** Other folders declaring the same name (ignored; first match wins). */
  readonly duplicates?: readonly string[];
  readonly pluginName?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** Fetched source owning a temporary clone or download; pass to `installSkills` and call `dispose()` when done. */
export interface SkillSource {
  readonly source: SourceInfo;
  readonly skills: readonly SkillInfo[];
  /** Delete temporary files (idempotent). */
  dispose(): Promise<void>;
}

export interface ResolveOptions extends BaseOptions {
  /** Git branch, tag, or full commit SHA (overrides `#ref` in source string). */
  ref?: string;
  fullDepth?: boolean;
  includeInternal?: boolean;
  git?: GitConfig;
  wellKnown?: WellKnownConfig;
}

export interface InstallOptions extends BaseOptions, InstallSettings {
  /** Git ref when `source` is a string (see `ResolveOptions.ref`). */
  ref?: string;
  /** Skill names to install. @default all skills in the source */
  skills?: readonly string[];
  /** Map source skill names to installed names (folder, lock key, and `SKILL.md` `name`). Each key must match one skill with unique targets. */
  rename?: Readonly<Record<string, string>>;
  /** Target agents allowed by `config.agents`. @default `config.agents.default` or auto-detected */
  agents?: readonly string[];
  telemetry?: boolean;
  /** JSON-serializable data attached to install telemetry. */
  metadata?: Readonly<Record<string, unknown>>;
}

export interface InstalledSkillTarget {
  readonly skill: string;
  readonly agent: string;
  readonly scope: Scope;
  readonly mode: 'symlink' | 'copy';
  readonly path: string;
  /** Shared copy linked by agents, when symlinked. */
  readonly canonicalPath?: string;
}

/** Skill skipped because the target agent's directory does not exist. */
export interface SkippedSkillTarget {
  readonly skill: string;
  readonly agent: string;
  readonly reason: 'missing-agent-directory';
}

export interface InstallFailure {
  readonly skill: string;
  readonly agent: string;
  readonly code: DiagnosticCode;
  readonly message: string;
}

export interface InstallResult {
  readonly source: SourceInfo;
  readonly installed: readonly InstalledSkillTarget[];
  readonly skipped: readonly SkippedSkillTarget[];
  readonly failed: readonly InstallFailure[];
}

export interface ListOptions extends BaseOptions {
  /** @default 'all' */
  scope?: Scope | 'all';
  /** Filter to these agents. */
  agents?: readonly string[];
}

export interface InstalledSkillInfo {
  readonly name: string;
  readonly description: string;
  readonly scope: Scope;
  /** Skill directory, or expected canonical path when missing. */
  readonly path: string;
  /** Detected agents that have the skill. */
  readonly agents: readonly string[];
  /** Lock file source, when tracked. */
  readonly source?: string;
  /** Original source skill name when installed with `rename`. */
  readonly renamedFrom?: string;
  readonly status: 'tracked' | 'modified' | 'untracked' | 'missing';
  /** On-disk agent placements (empty when missing). */
  readonly targets: readonly InstalledSkillTarget[];
  readonly lock?: {
    readonly sourceType: SourceType;
    readonly ref?: string;
    readonly commit?: string;
  };
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface ListResult {
  readonly skills: readonly InstalledSkillInfo[];
  /** Absolute lock paths, even if files do not exist yet. */
  readonly lockFiles: { readonly project: string; readonly global: string };
}

export interface RemoveOptions extends BaseOptions {
  /** @default 'project' */
  scope?: Scope;
  /** @default all agents */
  agents?: readonly string[];
  lockfile?: boolean;
  telemetry?: boolean;
}

export interface RemoveFailure {
  readonly skill: string;
  readonly code: DiagnosticCode;
  readonly message: string;
}

export interface RemoveResult {
  readonly removed: readonly string[];
  /** Names matching no installed or locked skill. */
  readonly notFound: readonly string[];
  readonly failed: readonly RemoveFailure[];
}
