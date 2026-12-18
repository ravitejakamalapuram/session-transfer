// Encodes the frames recorded by e2e/store-video.spec.ts into test-results/store-video/promo-video.mp4 (1080p, H.264).
// Each frame is held until the next one; holds longer than MAX_HOLD (extension work, not the script) are cut short.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const DIR = path.resolve(import.meta.dirname, '../test-results/store-video');
const OUT = path.resolve(import.meta.dirname, '../test-results/store-video/promo-video.mp4');
const MAX_HOLD = 3.6;

const frames = JSON.parse(fs.readFileSync(path.join(DIR, 'frames.json'), 'utf8'));
let list = '';
for (let i = 0; i < frames.length - 1; i++) {
  const hold = Math.min((frames[i + 1].t - frames[i].t) / 1000, MAX_HOLD);
  if (hold > 0) list += `file '${frames[i].file}'\nduration ${hold.toFixed(3)}\n`;
}
list += `file '${frames.at(-1).file}'\n`; // the concat demuxer ignores the last duration otherwise
fs.writeFileSync(path.join(DIR, 'list.txt'), list);
execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', path.join(DIR, 'list.txt'),
  '-vf', 'fps=30,format=yuv420p', '-c:v', 'libx264', '-preset', 'slow', '-crf', '18', '-movflags', '+faststart', OUT], { stdio: 'inherit' });
console.log(`wrote ${OUT}`);
