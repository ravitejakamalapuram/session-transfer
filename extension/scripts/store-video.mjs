// Encodes the frames recorded by e2e/store-video.spec.ts into test-results/store-video/promo-video.mp4
// and promo-video-vertical.mp4 (1080p, H.264): title card, then sender (left) and receiver (right) side by side on one clock, then end card.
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

// Optional narration: test-results/store-video/voiceover.wav, laid over the whole video from 0 s.
const VO = path.join(DIR, 'voiceover.wav');
const audio = fs.existsSync(VO) ? ['-i', VO] : [];
const audioMap = audio.length ? ['-map', '4:a', '-c:a', 'aac', '-b:a', '160k', '-shortest'] : [];

/** layout: 'wide' = 1920x1080, halves side by side; 'tall' = 1080x1920, halves stacked (LinkedIn, Shorts). */
function encode(out, layout) {
  const [w, h] = layout === 'wide' ? [1920, 1080] : [1080, 1920];
  const fit = `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=0x080b11,setsar=1,fps=30,format=yuv420p`;
  const join = layout === 'wide' ? 'hstack=shortest=1' : 'vstack=shortest=1';
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error',
    '-loop', '1', '-t', String(CARD), '-i', path.join(DIR, 'title.png'),
    '-f', 'concat', '-safe', '0', '-i', list('a', a),
    '-f', 'concat', '-safe', '0', '-i', list('b', b),
    '-loop', '1', '-t', String(CARD), '-i', path.join(DIR, 'end.png'),
    ...audio,
    '-filter_complex',
    `[0]${fit}[t];[1]fps=30,scale=960:1080,setsar=1[l];[2]fps=30,scale=960:1080,setsar=1[r];[l][r]${join},${fit}[m];[3]${fit}[e];[t][m][e]concat=n=3:v=1[out]`,
    '-map', '[out]', ...audioMap, '-c:v', 'libx264', '-preset', 'slow', '-crf', '18', '-movflags', '+faststart', out], { stdio: 'inherit' });
  console.log(`wrote ${out}`);
}
encode(OUT, 'wide');
encode(path.join(DIR, 'promo-video-vertical.mp4'), 'tall');
