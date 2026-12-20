// Append a verified Vite build to a shared local store. The caller selects
// the returned private manifest together with the corresponding Rails release.
import { createHash } from 'node:crypto';
import { linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

function directory(path) {
  if (!lstatSync(path).isDirectory()) throw new Error(`Expected a directory: ${path}`);
  return path;
}

function readFile(path) {
  if (!lstatSync(path).isFile()) throw new Error(`Expected a regular file: ${path}`);
  return readFileSync(path);
}

export function validateManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('Invalid Vite manifest');
  const chunks = Object.values(manifest);
  if (!chunks.some(chunk => chunk?.isEntry === true)) {
    throw new Error('Missing Vite entry');
  }

  const files = new Map();
  for (const { file, integrity } of chunks) {
    if (typeof file !== 'string' || !/^assets\/[\w.-]+-[\w-]{8}\.[a-z0-9]+$/i.test(file)) {
      throw new Error(`Invalid hashed Vite path: ${file}`);
    }
    if (files.has(file) && files.get(file) !== integrity) throw new Error(`Conflicting digests: ${file}`);
    files.set(file, integrity);
  }

  for (const chunk of chunks) {
    for (const field of ['imports', 'dynamicImports', 'css', 'assets']) {
      if (!Object.hasOwn(chunk, field)) continue;
      const refs = chunk[field];
      const byKey = field === 'imports' || field === 'dynamicImports';
      const known = ref => typeof ref === 'string' && (byKey ? Object.hasOwn(manifest, ref) : files.has(ref));
      if (!Array.isArray(refs) || !refs.every(known)) {
        throw new Error(`Invalid ${field} in ${chunk.file}`);
      }
    }
  }
  return files;
}

// Link complete temporary files into place without replacing an existing URL,
// including when another publisher wins the race.
function publish(source, destination) {
  try {
    linkSync(source, destination);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (!readFile(destination).equals(readFile(source))) throw new Error(`Asset collision: ${destination}`);
  }
}

export function stageViteAssets(build, store) {
  const source = realpathSync(build);
  const assets = directory(join(source, 'assets'));
  const metadata = directory(join(source, '.vite'));
  const bytes = readFile(join(metadata, 'manifest.json'));
  const files = validateManifest(JSON.parse(bytes));
  const id = createHash('sha256').update(bytes).digest('hex');

  mkdirSync(store, { recursive: true });
  const root = realpathSync(store);
  if (root === realpathSync('.')) throw new Error(`Unsafe store location: ${root}`);
  for (const path of [source, realpathSync('public')]) {
    if (root === path || root.startsWith(path + sep)) throw new Error(`Unsafe store location: ${root}`);
  }

  for (const dir of ['public', 'public/vite', 'public/vite/assets', 'manifests']) {
    const path = join(root, dir);
    mkdirSync(path, { recursive: true });
    directory(path);
  }

  const temp = mkdtempSync(join(root, '.stage-'));
  try {
    for (const [file, integrity] of files) {
      const data = readFile(join(assets, basename(file)));
      if (!data.length || integrity !== 'sha256-' + createHash('sha256').update(data).digest('base64')) {
        throw new Error(`Invalid Vite integrity: ${file}`);
      }
      writeFileSync(join(temp, basename(file)), data, { flag: 'wx', mode: 0o444 });
    }

    for (const file of files.keys()) {
      publish(join(temp, basename(file)), join(root, 'public/vite', file));
    }

    // No manifest becomes selectable until all of its assets are available.
    const manifest = join(root, 'manifests', id + '.json');
    writeFileSync(join(temp, 'manifest.json'), bytes, { flag: 'wx', mode: 0o444 });
    publish(join(temp, 'manifest.json'), manifest);
    return manifest;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3 || !process.argv[2]) throw new Error('Usage: node script/stage_vite_assets.mjs STORE');
  process.stdout.write(stageViteAssets('tmp/vite-build', process.argv[2]) + '\n');
}
