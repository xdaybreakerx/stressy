import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { createServer as createViteServer } from 'vite';

// An isolated origin can actually be shut down, avoiding Playwright WebKit's
// offline-emulation bug (microsoft/playwright#42775) without skipping coverage.
export async function testOrigin(
  rewrite?: (pathname: string, body: NonSharedBuffer) => NonSharedBuffer,
): Promise<{ url: string; updateWorker(): void; stop(): Promise<void> }> {
  const root = resolve('dist');
  const types: Record<string, string> = {
    html: 'text/html',
    js: 'text/javascript',
    css: 'text/css',
    mp4: 'video/mp4',
    json: 'application/json',
  };
  // Exercise the deployed policy, which the preview server does not cover offline.
  const csp = /Content-Security-Policy: (.+)/.exec(await readFile(resolve(root, '_headers'), 'utf8'))![1];
  let updatedWorker = false;
  const server = createServer(async (request, response) => {
    try {
      const pathname = decodeURIComponent(new URL(request.url!, 'http://localhost').pathname);
      const path = resolve(root, pathname === '/' ? 'index.html' : `.${pathname}`);
      if (!path.startsWith(root + sep)) {
        response.writeHead(403).end();
        return;
      }
      let body = await readFile(path);
      if (updatedWorker && pathname === '/sw.js')
        body = Buffer.from(body.toString().replace(/const BUILD = "([^"]+)";/, 'const BUILD = "$1-next";'));
      if (rewrite) body = rewrite(pathname === '/' ? '/index.html' : pathname, body);
      response.writeHead(200, {
        'Content-Type': types[path.split('.').pop()!] || 'application/octet-stream',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': csp,
      });
      response.end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No test origin address.');
  let stopped = false;
  return {
    url: `http://127.0.0.1:${address.port}`,
    updateWorker() {
      updatedWorker = true;
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      const closing = new Promise<void>((resolve, reject) =>
        server.close(error => (error ? reject(error) : resolve())),
      );
      server.closeAllConnections();
      await closing;
    },
  };
}

/** A development server of its own, so parallel tests and a running `npm run dev` never collide. */
export async function devServer(): Promise<{ url: string; stop(): Promise<void> }> {
  // Vite reads port 0 as its default port, so ask the system for a free one first.
  const probe = createServer();
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise(resolve => probe.close(resolve));
  const server = await createViteServer({ server: { host: '127.0.0.1', port, strictPort: true } });
  await server.listen();
  return { url: `http://127.0.0.1:${port}`, stop: () => server.close() };
}
