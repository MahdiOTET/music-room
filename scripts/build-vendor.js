// Bundles music-metadata for the browser as public/vendor/music-metadata.js.
const esbuild = require('esbuild');
const fs = require('fs');
const path = require('path');

const out = path.join(__dirname, '..', 'public', 'vendor', 'music-metadata.js');
fs.mkdirSync(path.dirname(out), { recursive: true });
esbuild.buildSync({
  stdin: {
    contents: "export { parseBlob, parseBuffer } from 'music-metadata';",
    resolveDir: path.join(__dirname, '..'),
    loader: 'js',
  },
  bundle: true,
  platform: 'browser',
  format: 'iife',
  globalName: 'MusicMetadata',
  minify: true,
  outfile: out,
});
console.log(`Wrote ${path.relative(process.cwd(), out)} (${fs.statSync(out).size} bytes)`);
