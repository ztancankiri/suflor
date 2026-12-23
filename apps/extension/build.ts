import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { context, type BuildOptions } from 'esbuild';

const watch = process.argv.includes('--watch');

rmSync('dist', { recursive: true, force: true });
mkdirSync('dist', { recursive: true });
cpSync('static', 'dist', { recursive: true });

const common: BuildOptions = {
  bundle: true,
  target: 'chrome116',
  platform: 'browser',
  sourcemap: watch ? 'inline' : false,
  minify: false, // readable code helps the Chrome Web Store review
  logLevel: 'info',
};

const builds: BuildOptions[] = [
  { ...common, entryPoints: ['src/background.ts'], outfile: 'dist/background.js', format: 'esm' },
  { ...common, entryPoints: ['src/content.ts'], outfile: 'dist/content.js', format: 'iife' },
  { ...common, entryPoints: ['src/page-bridge.ts'], outfile: 'dist/page-bridge.js', format: 'iife' },
  { ...common, entryPoints: ['src/popup.ts'], outfile: 'dist/popup.js', format: 'iife' },
];

const contexts = await Promise.all(builds.map((b) => context(b)));
if (watch) {
  await Promise.all(contexts.map((c) => c.watch()));
  console.log('Watching extension sources (static/ is copied once; restart to pick up changes there)...');
} else {
  await Promise.all(contexts.map((c) => c.rebuild()));
  await Promise.all(contexts.map((c) => c.dispose()));
  console.log('Extension built: load apps/extension/dist as an unpacked extension.');
}
