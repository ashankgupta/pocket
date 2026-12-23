import { copyFile, mkdir } from 'fs/promises';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const src = resolve(root, 'node_modules/@ffmpeg/core/dist/esm');
const dest = resolve(root, 'public/ffmpeg');

await mkdir(dest, { recursive: true });
await copyFile(`${src}/ffmpeg-core.js`, `${dest}/ffmpeg-core.js`);
await copyFile(`${src}/ffmpeg-core.wasm`, `${dest}/ffmpeg-core.wasm`);

console.log('FFmpeg core copied to public/ffmpeg/');
