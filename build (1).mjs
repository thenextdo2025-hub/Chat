// Bundle the Workers with esbuild (also proves the code builds for the Workers runtime). Output: dist/*.js
import { build } from 'esbuild';
import { mkdirSync } from 'node:fs';
mkdirSync('dist', { recursive: true });
for (const w of ['public', 'operator', 'restore']) {
  const r = await build({ entryPoints: [`src/worker/${w}.ts`], bundle: true, format: 'esm', target: 'es2022', platform: 'neutral', conditions: ['workerd', 'worker', 'browser'], outfile: `dist/${w}.js`, minify: false, loader: { '.sql': 'text' }, logLevel: 'warning', metafile: true });
  const bytes = Object.values(r.metafile.outputs)[0].bytes;
  console.log(`${w}.js ${(bytes / 1024).toFixed(1)} KB`);
}
