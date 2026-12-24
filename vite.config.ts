import { defineConfig } from 'vite';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';

function sourceFiles(dir: string): string[] {
  // Finder metadata such as .DS_Store must not change the build identity.
  return readdirSync(dir, { withFileTypes: true }).filter(entry => !entry.name.startsWith('.')).flatMap(entry =>
    entry.isDirectory() ? sourceFiles(`${dir}/${entry.name}`) : [`${dir}/${entry.name}`]);
}
const hash = createHash('sha256');
for (const path of [...sourceFiles('src'), ...sourceFiles('public'), ...sourceFiles('scripts'), 'index.html', 'display.html', 'package.json', 'package-lock.json', 'tsconfig.json', 'vite.config.ts', 'tailwind.config.js', 'postcss.config.js'].sort()) {
  hash.update(path).update(readFileSync(path));
}
const buildId = hash.digest('hex').slice(0, 16);
// public/_headers is the only copy of the deployed policy; preview serves the same one.
const csp = /Content-Security-Policy: (.+)/.exec(readFileSync('public/_headers', 'utf8'))![1];

export default defineConfig({
  define: { __APP_VERSION__: JSON.stringify(JSON.parse(readFileSync('package.json', 'utf8')).version), __BUILD_ID__: JSON.stringify(buildId) },
  build: { target: 'safari15.6', cssTarget: 'safari15.6', rollupOptions: { input: { app: 'index.html', display: 'display.html' } } },
  worker: { format: 'iife' },
  plugins: [{ name: 'build-identity', generateBundle() {
    this.emitFile({ type: 'asset', fileName: 'build.json', source: JSON.stringify({ buildId }) });
  } }],
  preview: { headers: { 'Content-Security-Policy': csp, 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' } },
});
