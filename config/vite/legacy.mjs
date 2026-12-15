import { transformSync } from '@babel/core';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { normalizePath } from 'vite';

const require = createRequire(import.meta.url);
const source = normalizePath(resolve('app/javascript'));

// Use Vite's URL loader for the two scripts passed to the OCR worker.
const workerScripts = Object.fromEntries([
  'tesseract.js-core/tesseract-core.wasm.js',
  'tesseract.js/dist/worker.min.js',
].map(name => [name, require.resolve(name) + '?url']));

export const aliases = {
  ...workerScripts,
  'offline-plugin/runtime': resolve('config/vite/offline_runtime.mjs'),
};

export default function legacy() {
  return {
    name: 'fedibird-legacy-sources',
    enforce: 'pre',
    transform(code, id) {
      if (!id.startsWith(source + '/') || !/\.(js|tsx?)$/.test(id)) return;

      // With base './', module URLs follow the entry's origin and directory.
      if (id === `${source}/packs/public-path.js`) {
        return { code: '', moduleSideEffects: false };
      }

      // Rails also needs images that no JS or stylesheet imports. The build
      // emits those explicitly, so the Webpack-only context must not execute.
      if (id === `${source}/mastodon/common.js`) {
        const context = "require.context('../images/', true);";
        if (!code.includes(context)) this.error('Check the Webpack image context');
        code = code.replace(context, '');
      }

      // Legacy .js files include JSX, decorators and build-time preval calls.
      return transformSync(code, {
        filename: id,
        babelrc: false,
        configFile: false,
        presets: ['@babel/preset-react', '@babel/preset-typescript'],
        plugins: [
          ['@babel/plugin-proposal-decorators', { legacy: true }],
          ['@babel/plugin-transform-class-properties', { loose: true }],
          'babel-plugin-preval',
        ],
      });
    },
  };
}
