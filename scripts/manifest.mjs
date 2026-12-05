import { existsSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = resolve(root, 'dist');
const urls = [];

function collect(directory, prefix) {
  if (!existsSync(directory)) return;
  for (const name of readdirSync(directory).sort()) {
    const full = join(directory, name);
    if (statSync(full).isFile()) urls.push(`${prefix}/${name}`);
  }
}

urls.unshift('./manifest.webmanifest', './icon-192.png', './icon-512.png', './sw.js');

collect(join(dist, 'assets'), './assets');
collect(join(dist, 'ffmpeg'), './ffmpeg');

writeFileSync(join(dist, 'cache-manifest.json'), JSON.stringify(urls));
console.log(`wrote cache-manifest.json (${urls.length} files)`);
