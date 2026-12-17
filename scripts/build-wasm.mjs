// Build the wasm package the worker imports.
//
//   node scripts/build-wasm.mjs [--workspace ../torcular] [--out <dir>]
//
// The engine crate lives in the workspace (the umbrella repo, or a checkout of
// torcular-web that can resolve its git dependencies).  `wasm-bindgen` must be
// on PATH: `cargo install wasm-bindgen-cli --version <matching>`.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..');

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

const workspace = resolve(repo, arg('workspace', '../torcular'));
const outDir = resolve(repo, arg('out', 'vendor/torcular-web/examples/pkg'));
const target = 'wasm32-unknown-unknown';
const features = arg('features', '');

if (!existsSync(join(workspace, 'Cargo.toml'))) {
  console.error(`no Cargo.toml at ${workspace}; pass --workspace <torcular checkout>`);
  process.exit(2);
}
if (spawnSync('wasm-bindgen', ['--version'], { stdio: 'ignore' }).status !== 0) {
  console.error('wasm-bindgen not found on PATH; install wasm-bindgen-cli');
  process.exit(2);
}

const cargo = spawnSync(
  'cargo',
  [
    'build',
    '--release',
    '--target',
    target,
    '-p',
    'torcular-web',
    '--manifest-path',
    join(workspace, 'Cargo.toml'),
    ...(features ? ['--features', features] : []),
  ],
  { stdio: 'inherit' },
);
if (cargo.status !== 0) {
  process.exit(cargo.status ?? 1);
}

mkdirSync(outDir, { recursive: true });
const wasm = join(workspace, 'target', target, 'release', 'torcular_web.wasm');
const bindgen = spawnSync(
  'wasm-bindgen',
  ['--target', 'web', '--out-dir', outDir, '--out-name', 'torcular_web', wasm],
  { stdio: 'inherit' },
);
if (bindgen.status !== 0) {
  process.exit(bindgen.status ?? 1);
}

console.log(`wasm package written to ${outDir}`);
