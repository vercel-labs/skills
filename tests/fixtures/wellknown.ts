import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

export async function withWellKnownDemo<T>(run: (url: string) => Promise<T>): Promise<T> {
  const server = createServer((req, res) => {
    if (req.url === '/.well-known/agent-skills/index.json') {
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({ skills: [{ name: 'demo', description: 'Demo', files: ['SKILL.md'] }] })
      );
    } else if (req.url === '/.well-known/agent-skills/demo/SKILL.md') {
      res.end('---\nname: demo\ndescription: Demo\n---\n# Demo\n');
    } else {
      res.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    return await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.close();
  }
}
