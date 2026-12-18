// Encodes the frames recorded by e2e/store-video.spec.ts into test-results/store-video/promo-video.mp4
// (1080p, H.264): title card, then sender (left) and receiver (right) side by side on one clock, then end card.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const DIR = path.resolve(import.meta.dirname, '../test-results/store-video');
const OUT = path.join(DIR, 'promo-video.mp4');
const CARD = 3.5; // seconds for the title and end cards

const { t0, tEnd, a, b } = JSON.parse(fs.readFileSync(path.join(DIR, 'frames.json'), 'utf8'));

/** concat-demuxer list: each frame is held until the next one, from t0 to tEnd. */
function list(name, frames) {
  let s = '';
  for (let i = 0; i < frames.length; i++) {
    const from = i === 0 ? t0 : frames[i].t;
    const to = i + 1 < frames.length ? frames[i + 1].t : tEnd;
    if (to > from) s += `file '${frames[i].file}'\nduration ${((to - from) / 1000).toFixed(3)}\n`;
  }
  s += `file '${frames.at(-1).file}'\n`; // the demuxer needs the last file repeated to honour its duration
  const f = path.join(DIR, `${name}.txt`);
  fs.writeFileSync(f, s);
  return f;
}

const v = 'fps=30,scale=1920:1080,setsar=1,format=yuv420p';
execFileSync('ffmpeg', ['-y', '-loglevel', 'error',
  '-loop', '1', '-t', String(CARD), '-i', path.join(DIR, 'title.png'),
  '-f', 'concat', '-safe', '0', '-i', list('a', a),
  '-f', 'concat', '-safe', '0', '-i', list('b', b),
  '-loop', '1', '-t', String(CARD), '-i', path.join(DIR, 'end.png'),
  '-filter_complex',
  `[0]${v}[t];[1]fps=30,scale=960:1080,setsar=1[l];[2]fps=30,scale=960:1080,setsar=1[r];[l][r]hstack=shortest=1,${v}[m];[3]${v}[e];[t][m][e]concat=n=3:v=1[out]`,
  '-map', '[out]', '-c:v', 'libx264', '-preset', 'slow', '-crf', '18', '-movflags', '+faststart', OUT], { stdio: 'inherit' });
console.log(`wrote ${OUT}`);
