import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, resolve } from 'node:path';
import { build, normalizePath } from 'vite';
import integrity from 'vite-plugin-manifest-sri';
import { load } from 'js-yaml';

import legacy, { aliases } from '../config/vite/legacy.mjs';
import generateLocalePacks from '../config/webpack/generateLocalePacks.js';

const source = 'app/javascript';
const { static_assets_extensions: extensions } = load(readFileSync('config/webpacker.yml', 'utf8')).production;
const input = {};
function addEntry(name, file) {
  if (Object.hasOwn(input, name)) throw new Error(`Duplicate entry: ${name}`);
  input[name] = resolve(file);
}

for (const file of readdirSync(`${source}/packs`, { recursive: true })) {
  // public-path only configures Webpack. The mailer layout requests CSS
  // directly, so emit it as an entry with its own manifest SRI.
  if (file === 'public-path.js' || file === 'mailer.js') continue;
  if (/\.(js|tsx?)$/.test(file) && !file.endsWith('.d.ts')) {
    addEntry(file.replace(/\.[^/.]+$/, ''), `${source}/packs/${file}`);
  }
}
addEntry('mailer', `${source}/styles/mailer.scss`);
for (const file of generateLocalePacks({ vite: true })) addEntry(basename(file, '.js'), file);
for (const [name, file] of Object.entries(load(readFileSync('config/themes.yml', 'utf8')))) {
  addEntry(name, `${source}/${file}`);
}

await build({
  configFile: false,
  logLevel: 'warn',
  envDir: false,
  publicDir: false,
  base: './',
  cacheDir: 'tmp/vite-cache',
  plugins: [
    legacy(),
    {
      name: 'fedibird-rails-images',
      buildStart() {
        for (const path of readdirSync(`${source}/images`, { recursive: true })) {
          const file = normalizePath(`${source}/images/${path}`);
          if (!extensions.includes(extname(file).toLowerCase()) || !statSync(file).isFile()) continue;
          this.emitFile({
            type: 'asset',
            name: basename(file),
            originalFileName: file,
            source: readFileSync(file),
          });
        }
      },
    },
    integrity({ algorithms: ['sha256'], manifestPaths: ['.vite/manifest.json'] }),
  ],
  resolve: {
    alias: {
      ...aliases,
      mastodon: resolve(source, 'mastodon'),
      fonts: resolve(source, 'fonts'),
      images: resolve(source, 'images'),
    },
  },
  css: {
    preprocessorMaxWorkers: 1,
    preprocessorOptions: {
      scss: { silenceDeprecations: ['import', 'global-builtin', 'color-functions'] },
    },
  },
  build: {
    outDir: 'tmp/vite-build',
    manifest: true,
    assetsInlineLimit: 0,
    rolldownOptions: { input },
  },
});
