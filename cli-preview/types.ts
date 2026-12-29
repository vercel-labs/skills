export interface SceneMeta {
  /** Stable unique identifier, e.g. `cli/banner` or `prompt/search-multiselect-flat`. */
  id: string;
  /** Group name, e.g. `cli`, `prompt`, `add`, `commands`. */
  group: string;
  /** Human-readable scene title. */
  title: string;
  /** Short description of the simulated UI state. */
  description: string;
  /** Terminal viewport columns for deterministic rendering (default: 100). */
  columns?: number;
}

export interface PreviewScene extends SceneMeta {
  /** Apply terminal line wrapping before resolving cursor movement. */
  wrap?: boolean;
  /** Execute real production UI code and return raw ANSI output. */
  render: () => Promise<string> | string;
}

export interface SceneCapture {
  meta: Required<SceneMeta>;
  /** Resolved final terminal frame with canonical SGR ANSI codes preserved. */
  ansi: string;
  /** Plain text terminal frame (VT escapes stripped) for readable git diffs. */
  text: string;
  /** Snapshot filename stem, e.g. `cli__banner`. */
  snapshotKey: string;
}

export function sceneSnapshotKey(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]+/g, '__');
}
