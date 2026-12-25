import { readdir, readFile, writeFile } from 'node:fs/promises';
async function files(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  return (await Promise.all(entries.map(entry => entry.isDirectory() ? files(`${dir}/${entry.name}`) : `${dir}/${entry.name}`))).flat();
}
const { buildId } = JSON.parse(await readFile('dist/build.json', 'utf8'));
const assets = (await files('dist')).map(path => path.slice(5))
  .filter(path => !['_headers', 'sw.js', 'build.json'].includes(path) && !path.split('/').some(part => part.startsWith('.')));
const source = `
const BUILD = ${JSON.stringify(buildId)};
const CACHE = 'stressy-' + BUILD;
const ASSETS = ${JSON.stringify(assets)};
const urls = ASSETS.map(path => new URL(path, self.registration.scope).href);
self.addEventListener('install', event => event.waitUntil((async () => {
  const cache = await caches.open(CACHE);
  // Skip the HTTP cache: it may hold an older copy of an unhashed asset, and Firefox
  // revalidates the partly cached clip into a 206 response, which cannot be stored.
  try { await cache.addAll(urls.map(url => new Request(url, { cache: 'reload' }))); } catch (error) { await caches.delete(CACHE); throw error; }
})()));
// No skipWaiting or clients.claim: an update cannot replace the worker controlling
// an active session. Activation naturally waits for old tabs to close.
self.addEventListener('activate', event => event.waitUntil((async () => {
  for (const key of await caches.keys()) if (key.startsWith('stressy-') && key !== CACHE) await caches.delete(key);
})()));
self.addEventListener('message', event => {
  if (event.data?.type !== 'verify') return;
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    const entries = await Promise.all(urls.map(url => cache.match(url)));
    event.ports[0]?.postMessage({ ready: entries.every(Boolean), buildId: BUILD });
  })());
});
self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET' || new URL(event.request.url).origin !== self.location.origin) return;
  const url = new URL(event.request.url);
  // Preserve explicit HTML entry points offline; retain the app fallback for
  // other navigation URLs. Hosts may rewrite links to omit .html. Query strings
  // do not create duplicate page caches.
  const page = new URL(url.pathname, self.location.origin).href;
  const target = event.request.mode === 'navigate'
    ? [page, page + '.html'].find(url => urls.includes(url)) || new URL('index.html', self.registration.scope).href
    : url.href;
  if (!urls.includes(target)) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const cached = await cache.match(target);
    if (!cached) return fetch(event.request);
    // Safari media playback issues byte-range requests, including offline.
    const range = event.request.headers.get('range');
    if (!range) return cached;
    const buffer = await cached.arrayBuffer(), length = buffer.byteLength;
    const match = /^bytes=(\\d*)-(\\d*)$/.exec(range);
    if (!match || (!match[1] && !match[2])) return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + length } });
    let start = match[1] ? Number(match[1]) : Math.max(0, length - Number(match[2]));
    let end = match[1] && match[2] ? Math.min(Number(match[2]), length - 1) : length - 1;
    if (start >= length || start > end) return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + length } });
    const headers = new Headers(cached.headers);
    headers.set('Content-Range', 'bytes ' + start + '-' + end + '/' + length);
    headers.set('Content-Length', String(end - start + 1)); headers.set('Accept-Ranges', 'bytes');
    return new Response(buffer.slice(start, end + 1), { status: 206, headers });
  })());
});
`;
await writeFile('dist/sw.js', source);
console.log(`Offline manifest: ${assets.length} assets, build ${buildId}`);
