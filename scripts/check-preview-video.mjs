// Optional asset verification; FFmpeg is not a browser or npm-check dependency.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const path = 'public/media/stress-pattern.mp4';
const decoder = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', path, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { stdio: ['ignore', 'pipe', 'inherit'] });
const completed = new Promise((resolve, reject) => { decoder.once('error', reject); decoder.once('close', resolve); });
const linear = Array.from({ length: 256 }, (_, value) => value / 255 <= .04045 ? value / 255 / 12.92 : ((value / 255 + .055) / 1.055) ** 2.4);
let bytes = 0, minimum = 255, maximum = 0, maximumSrgbLuminance = 0, maximumRedRatio = 0;
let trailing = Buffer.alloc(0);
for await (const chunk of decoder.stdout) {
  bytes += chunk.length;
  const pixels = trailing.length ? Buffer.concat([trailing, chunk]) : chunk;
  const end = pixels.length - pixels.length % 3;
  for (let i = 0; i < end; i += 3) {
    const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
    minimum = Math.min(minimum, r, g, b); maximum = Math.max(maximum, r, g, b);
    const lr = linear[r], lg = linear[g], lb = linear[b], sum = lr + lg + lb;
    maximumSrgbLuminance = Math.max(maximumSrgbLuminance, .2126 * lr + .7152 * lg + .0722 * lb);
    maximumRedRatio = Math.max(maximumRedRatio, sum ? lr / sum : 0);
  }
  trailing = pixels.subarray(end); // At most two bytes; never retain the decoded clip.
}
const code = await completed;
const result = { code, bytes, minimum, maximum, maximumSrgbLuminance, maximumRedRatio };
if (code !== 0 || bytes !== 1280 * 720 * 3 * 180 || trailing.length || maximumSrgbLuminance > .09 || maximumRedRatio >= .8) throw new Error(`Preview video outside bounds: ${JSON.stringify(result)}`);
console.log(JSON.stringify({ sha256: createHash('sha256').update(await readFile(path)).digest('hex'), frames: 180, ...result }, null, 2));
