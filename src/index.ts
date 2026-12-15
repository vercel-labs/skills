/** Public programmatic API guarded by `__snapshots__/tsnapi`. Export by name only; see docs/api.md. */

export { getSupportedAgents, detectAgents } from './api/agents.ts';
export { loadConfig } from './api/load-config.ts';
export { resolveSource } from './api/resolve.ts';
export { installSkills } from './api/install.ts';
export { listSkills } from './api/list.ts';
export { removeSkills } from './api/remove.ts';
export { searchSkills } from './api/search.ts';
export { diagnostics, isDiagnostic } from './diagnostics.ts';
export { version } from './api/version.ts';

export type {
  AgentInfo,
  AgentsConfig,
  AuditConfig,
  BaseOptions,
  ConfigValueSource,
  DetectAgentsResult,
  Diagnostic,
  DiagnosticCode,
  GitConfig,
  GitignoreMode,
  InstalledSkillInfo,
  InstalledSkillTarget,
  InstallFailure,
  InstallMode,
  InstallOptions,
  InstallResult,
  InstallSettings,
  ListOptions,
  ListResult,
  LoadConfigOptions,
  LoadConfigResult,
  ProgressEvent,
  ProgressHandler,
  RemoveFailure,
  RemoveOptions,
  RemoveResult,
  ResolveOptions,
  Scope,
  SearchOptions,
  SearchResult,
  SkillInfo,
  SkillSearchHit,
  SkillsConfig,
  SkillSource,
  SkippedSkillTarget,
  SourceInfo,
  SourceType,
  WarningHandler,
  WellKnownConfig,
} from './api/types.ts';
