// Preload in CLI subprocesses so discovery and installation use the same offline catalog.
const skills = [
  { name: 'demo', description: 'Public skill' },
  { name: 'hidden', description: 'Internal skill' },
];

globalThis.fetch = async (url) => {
  const base = 'https://registry.example.com/.well-known/agent-skills';
  if (String(url) === `${base}/index.json`) {
    return Response.json({
      skills: skills.map((skill) => ({ ...skill, files: ['SKILL.md', 'reference.txt'] })),
    });
  }
  for (const { name, description } of skills) {
    if (String(url) === `${base}/${name}/SKILL.md`) {
      const metadata = name === 'hidden' ? 'metadata:\n  internal: true\n' : '';
      return new Response(
        `---\nname: ${name}\ndescription: ${description}\n${metadata}---\n# ${name}`
      );
    }
    if (String(url) === `${base}/${name}/reference.txt`) return new Response(name);
  }
  return new Response(null, { status: 404 });
};
