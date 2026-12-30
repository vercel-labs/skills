import '../env.ts';
import type { SearchItem } from '../../src/ui/search-multiselect.ts';
import { captureSearchMultiselect } from '../harness.ts';
import type { PreviewScene } from '../types.ts';

const flatSkillItems: SearchItem<string>[] = [
  {
    value: 'vercel-react-best-practices',
    label: 'vercel-react-best-practices',
    hint: 'React & Next.js',
    detail:
      'Performance optimization guidelines for React and Next.js applications, covering waterfalls, bundle size, and Server Components.',
  },
  {
    value: 'web-design-guidelines',
    label: 'web-design-guidelines',
    hint: 'UI & Accessibility',
    detail:
      'Audit interfaces against Web Interface Guidelines including contrast, keyboard navigation, and responsive layout polish.',
  },
  {
    value: 'composition-patterns',
    label: 'composition-patterns',
    hint: 'Architecture',
    detail:
      'Composable component patterns that avoid boolean prop proliferation and scale cleanly across design systems.',
  },
  {
    value: 'supabase-postgres-best-practices',
    label: 'supabase-postgres-best-practices',
    hint: 'Database',
    detail: 'Indexing, RLS policy tuning, and query planning best practices for Postgres.',
  },
];

const groupedSkillItems: SearchItem<string>[] = [
  {
    value: 'ask-matt',
    label: 'ask-matt',
    group: 'Engineering',
    detail: 'Structured TypeScript architecture and testing feedback.',
  },
  {
    value: 'tdd',
    label: 'tdd',
    group: 'Engineering',
    detail: 'Red-green-refactor workflow with fast unit feedback loops.',
  },
  {
    value: 'kmp-module-setup',
    label: 'kmp-module-setup',
    group: 'Team Mobile',
    detail: 'Scaffold shared Kotlin Multiplatform Gradle modules.',
  },
  {
    value: 'kmp-test-seams',
    label: 'kmp-test-seams',
    group: 'Team Mobile',
    detail: 'Introduce platform-independent fakes for KMP test suites.',
  },
  {
    value: 'release-notes',
    label: 'release-notes',
    detail: 'Draft concise changelog summaries from merged pull requests.',
  },
];

const lockedUniversalAgents = {
  title: 'Universal (.agents/skills)',
  items: [
    { value: 'codex', label: 'Codex' },
    { value: 'cursor', label: 'Cursor' },
    { value: 'opencode', label: 'OpenCode' },
  ],
  hiddenCount: 4,
};

const additionalAgentItems: SearchItem<string>[] = [
  { value: 'claude-code', label: 'Claude Code', hint: '.claude/skills' },
  { value: 'cline', label: 'Cline', hint: '.cline/skills' },
  { value: 'windsurf', label: 'Windsurf', hint: '.windsurf/skills' },
  { value: 'roo', label: 'Roo Code', hint: '.roo/skills' },
  { value: 'goose', label: 'Goose', hint: '.goose/skills' },
];

const manyAdditionalAgentItems: SearchItem<string>[] = [
  { value: 'claude-code', label: 'Claude Code', hint: '.claude/skills' },
  { value: 'windsurf', label: 'Windsurf', hint: '.windsurf/skills' },
  { value: 'roo', label: 'Roo Code', hint: '.roo/skills' },
  { value: 'goose', label: 'Goose', hint: '.goose/skills' },
  { value: 'trae', label: 'Trae', hint: '.trae/skills' },
  { value: 'continue', label: 'Continue', hint: '.continue/skills' },
  { value: 'junie', label: 'Junie', hint: '.junie/skills' },
  { value: 'kiro-cli', label: 'Kiro CLI', hint: '.kiro/skills' },
  { value: 'augment', label: 'Augment', hint: '.augment/skills' },
  { value: 'bob', label: 'IBM Bob', hint: '.bob/skills' },
];

export const searchMultiselectScenes: readonly PreviewScene[] = [
  {
    id: 'prompt/search-multiselect-flat',
    group: 'prompt',
    title: 'Search Multiselect (Flat)',
    description:
      'Initial flat skill picker with Select All, descriptions pane, and selected count.',
    columns: 100,
    render: () =>
      captureSearchMultiselect(
        {
          message: 'Select skills to install',
          items: flatSkillItems,
          initialSelected: ['vercel-react-best-practices'],
          selectAll: true,
          showDetail: true,
          required: true,
        },
        [{ type: 'key', name: 'down' }],
        { expectSettled: false }
      ),
  },
  {
    id: 'prompt/search-multiselect-grouped',
    group: 'prompt',
    title: 'Search Multiselect (Grouped)',
    description: 'Grouped plugin skills showing tree connectors and ←→ collapse/expand hint.',
    columns: 100,
    render: () =>
      captureSearchMultiselect(
        {
          message: 'Select skills to install',
          items: groupedSkillItems,
          initialSelected: ['ask-matt'],
          selectGroups: true,
          searchable: true,
          showDetail: true,
        },
        [],
        { expectSettled: false }
      ),
  },
  {
    id: 'prompt/search-multiselect-collapsed',
    group: 'prompt',
    title: 'Search Multiselect (Collapsed Group)',
    description: 'Grouped skill picker after pressing ← to collapse the Engineering group.',
    columns: 100,
    render: () =>
      captureSearchMultiselect(
        {
          message: 'Select skills to install',
          items: groupedSkillItems,
          initialSelected: ['ask-matt'],
          selectGroups: true,
          searchable: true,
          showDetail: true,
        },
        [{ type: 'key', name: 'left' }],
        { expectSettled: false }
      ),
  },
  {
    id: 'prompt/search-multiselect-filtering',
    group: 'prompt',
    title: 'Search Multiselect (Filtering)',
    description:
      'Grouped picker after typing "kmp": matching group expands and collapse hint hides.',
    columns: 100,
    render: () =>
      captureSearchMultiselect(
        {
          message: 'Select skills to install',
          items: groupedSkillItems,
          selectGroups: true,
          searchable: true,
          showDetail: true,
        },
        [{ type: 'text', value: 'kmp' }],
        { expectSettled: false }
      ),
  },
  {
    id: 'prompt/search-multiselect-exact-wrap',
    group: 'prompt',
    title: 'Search Multiselect (Exact fit)',
    description: 'Keep the final word when a description fills the first row exactly.',
    columns: 60,
    render: () =>
      captureSearchMultiselect(
        {
          message: 'Select skills to install',
          items: [
            {
              value: 'code-review',
              label: 'code-review',
              detail:
                'Review pull requests and flag missing regression tests. Read related issues and summarize the proposed changes.',
            },
          ],
          showDetail: true,
        },
        [],
        { columns: 60, expectSettled: false }
      ),
  },
  {
    id: 'prompt/search-multiselect-agents-locked',
    group: 'prompt',
    title: 'Search Multiselect (Locked Universal Agents)',
    description:
      'Agent picker with locked Universal section and filtered additional agents ("cl").',
    columns: 100,
    render: () =>
      captureSearchMultiselect(
        {
          message: 'Which agents do you want to install to?',
          items: additionalAgentItems,
          initialSelected: ['claude-code'],
          lockedSection: lockedUniversalAgents,
          searchable: true,
        },
        [{ type: 'text', value: 'cl' }],
        { expectSettled: false }
      ),
  },
  {
    id: 'prompt/search-multiselect-many-agents',
    group: 'prompt',
    title: 'Search Multiselect (Many Detected Agents)',
    description:
      'Agent picker with many universal and additional agents detected and pre-selected, showing compact header and summary.',
    columns: 100,
    render: () =>
      captureSearchMultiselect(
        {
          message: 'Which agents do you want to install to?',
          items: manyAdditionalAgentItems,
          initialSelected: ['claude-code', 'windsurf', 'roo', 'goose', 'trae', 'continue'],
          lockedSection: {
            ...lockedUniversalAgents,
            hiddenCount: 10,
          },
          searchable: true,
        },
        [],
        { expectSettled: false }
      ),
  },
  {
    id: 'prompt/search-multiselect-required-error',
    group: 'prompt',
    title: 'Search Multiselect (Required Guard)',
    description: 'Pressing Enter with required: true and zero items keeps prompt open.',
    columns: 100,
    render: () =>
      captureSearchMultiselect(
        {
          message: 'Select skills to install',
          items: flatSkillItems,
          initialSelected: [],
          required: true,
          showDetail: true,
        },
        [{ type: 'key', name: 'return' }],
        { expectSettled: false }
      ),
  },
  {
    id: 'prompt/search-multiselect-submitted',
    group: 'prompt',
    title: 'Search Multiselect (Submitted)',
    description:
      'Collapsed submitted frame after toggling selection with Space and confirming with Enter.',
    columns: 100,
    render: () =>
      captureSearchMultiselect(
        {
          message: 'Select skills to install',
          items: flatSkillItems,
          initialSelected: [],
          required: true,
        },
        [
          { type: 'key', name: 'space' },
          { type: 'key', name: 'down' },
          { type: 'key', name: 'space' },
          { type: 'key', name: 'return' },
        ],
        { expectSettled: true }
      ),
  },
  {
    id: 'prompt/search-multiselect-cancelled',
    group: 'prompt',
    title: 'Search Multiselect (Cancelled)',
    description: 'Cancelled state with strikethrough label after pressing Escape.',
    columns: 100,
    render: () =>
      captureSearchMultiselect(
        {
          message: 'Select skills to install',
          items: flatSkillItems,
          initialSelected: ['vercel-react-best-practices'],
        },
        [{ type: 'key', name: 'escape' }],
        { expectSettled: true }
      ),
  },
];
