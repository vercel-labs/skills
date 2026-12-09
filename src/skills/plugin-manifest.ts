import { readFile, realpath } from 'fs/promises';
import { dirname, join, normalize, resolve, sep } from 'path';

const isContained = (t: string, b: string) => {
  const [nb, nt] = [normalize(resolve(b)), normalize(resolve(t))];
  return nt === nb || nt.startsWith(nb.endsWith(sep) ? nb : nb + sep);
};
const readJson = async <T>(base: string, rel: string): Promise<T | null> => {
  try {
    const [rb, rt] = await Promise.all([realpath(base), realpath(join(base, rel))]);
    return isContained(rt, rb) ? (JSON.parse(await readFile(rt, 'utf-8')) as T) : null;
  } catch {
    return null;
  }
};
type Manifest = { skills?: string[]; name?: string };
type Marketplace = {
  metadata?: { pluginRoot?: string };
  plugins?: Array<Manifest & { source?: string | { source: string; repo?: string } }>;
};

async function forEachPlugin(
  base: string,
  visit: (pb: string, p: Manifest) => void
): Promise<void> {
  const mp = await readJson<Marketplace>(base, '.claude-plugin/marketplace.json');
  const root = mp?.metadata?.pluginRoot;
  if (mp && (root === undefined || root.startsWith('./'))) {
    for (const p of mp.plugins ?? []) {
      if (p.source !== undefined && (typeof p.source !== 'string' || !p.source.startsWith('./')))
        continue;
      const pb = join(base, root ?? '', p.source ?? '');
      if (isContained(pb, base)) visit(pb, p);
    }
  }
  const single = await readJson<Manifest>(base, '.claude-plugin/plugin.json');
  if (single) visit(base, single);
}
export const getPluginSkillPaths = async (base: string): Promise<string[]> => {
  const dirs: string[] = [];
  await forEachPlugin(base, (pb, p) => {
    for (const s of p.skills ?? [])
      if (s.startsWith('./') && isContained(dirname(join(pb, s)), base))
        dirs.push(dirname(join(pb, s)));
    dirs.push(join(pb, 'skills'));
  });
  return dirs;
};
export const getPluginGroupings = async (base: string): Promise<Map<string, string>> => {
  const map = new Map<string, string>();
  await forEachPlugin(base, (pb, p) => {
    if (p.name)
      for (const s of p.skills ?? [])
        if (s.startsWith('./') && isContained(join(pb, s), base))
          map.set(resolve(join(pb, s)), p.name);
  });
  return map;
};
