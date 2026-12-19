// Encodes the frames recorded by e2e/store-video.spec.ts into video-out/store-video/promo-video.mp4
// and promo-video-vertical.mp4 (1080p, H.264): title card, then sender (left) and receiver (right) side by side on one clock, then end card.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const DIR = path.resolve(import.meta.dirname, '../video-out', process.argv[2] ?? 'store-video'); // or store-video-live
const OUT = path.join(DIR, 'promo-video.mp4');
const CARD = 3.5; // seconds for the title and end cards

const { t0, tEnd, a, b } = JSON.parse(fs.readFileSync(path.join(DIR, 'frames.json'), 'utf8'));

/** concat-demuxer list: each frame is held until the next one, from t0 to tEnd. */
function list(name, frames) {
  const q = (p) => `'${p.replaceAll("'", "'\\''")}'`; // concat-demuxer quoting
  let s = '';
  for (let i = 0; i < frames.length; i++) {
    const from = i === 0 ? t0 : frames[i].t;
    const to = i + 1 < frames.length ? frames[i + 1].t : tEnd;
    if (to > from) s += `file ${q(frames[i].file)}\nduration ${((to - from) / 1000).toFixed(3)}\n`;
  }
  s += `file ${q(frames.at(-1).file)}\n`; // the demuxer needs the last file repeated to honour its duration
  const f = path.join(DIR, `${name}.txt`);
  fs.writeFileSync(f, s);
  return f;
}

// Optional narration: video-out/store-video/voiceover.wav, laid over the whole video from 0 s.
// Optional hook: video-out/store-video/hook.mp4 (for example an AI clip); seconds HOOK_START.. replace the title card.
const VO = path.join(DIR, 'voiceover.wav');
const HOOK = path.join(DIR, 'hook.mp4');
const HOOK_START = process.env.HOOK_START ?? '3';
const useHook = fs.existsSync(HOOK);

const DUR = (2 * CARD + (tEnd - t0) / 1000).toFixed(3); // narration is padded or cut to the video's length

/** layout: 'wide' = 1920x1080, halves side by side; 'tall' = 1080x1920, halves stacked (LinkedIn, Shorts). */
function encode(out, layout) {
  const hook = useHook && layout === 'wide'; // a 16:9 clip letterboxed in 9:16 is too small to read; tall keeps the title card
  const [w, h] = layout === 'wide' ? [1920, 1080] : [1080, 1920];
  const fit = `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=0x080b11,setsar=1,fps=30,format=yuv420p`;
  const join = layout === 'wide' ? 'hstack=shortest=1' : 'vstack=shortest=1';
  const inputs = [
    ...(hook ? ['-ss', HOOK_START, '-t', String(CARD), '-i', HOOK] : ['-loop', '1', '-t', String(CARD), '-i', path.join(DIR, 'title.png')]),
    '-f', 'concat', '-safe', '0', '-i', list('a', a),
    '-f', 'concat', '-safe', '0', '-i', list('b', b),
    '-loop', '1', '-t', String(CARD), '-i', path.join(DIR, 'end.png'),
    ...(hook ? ['-i', path.join(DIR, 'hook-text.png')] : []),
    ...(fs.existsSync(VO) ? ['-i', VO] : []),
  ];
  const audioIdx = fs.existsSync(VO) ? (hook ? 5 : 4) : -1;
  // The hook keeps its whole 16:9 frame (and any AI-content mark on it), with its caption at the bottom.
  const first = !hook ? `[0]${fit}[t]` : `[0]scale=1920:1080,setsar=1[hv];[hv][4]overlay=0:H-h,${fit}[t]`;
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...inputs,
    '-filter_complex',
    `${first};[1]fps=30,scale=960:1080,setsar=1[l];[2]fps=30,scale=960:1080,setsar=1[r];[l][r]${join},${fit}[m];[3]${fit}[e];[t][m][e]concat=n=3:v=1[out]${audioIdx >= 0 ? `;[${audioIdx}:a]apad=whole_dur=${DUR},atrim=0:${DUR}[aud]` : ''}`,
    '-map', '[out]', ...(audioIdx >= 0 ? ['-map', '[aud]', '-c:a', 'aac', '-b:a', '160k'] : []),
    '-c:v', 'libx264', '-preset', 'slow', '-crf', '18', '-movflags', '+faststart', out], { stdio: 'inherit' });
  console.log(`wrote ${out}`);
}
encode(OUT, 'wide');
encode(path.join(DIR, 'promo-video-vertical.mp4'), 'tall');
