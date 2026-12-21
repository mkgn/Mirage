import { rmSync, mkdirSync } from 'node:fs';

rmSync('./dist', { recursive: true, force: true });
mkdirSync('./dist', { recursive: true });

const babelExternals = [
  '@babel/parser',
  '@babel/traverse',
  '@babel/generator',
  '@babel/types',
];

const targets: Array<{
  entry: string;
  outName: string;
  target: 'node' | 'browser' | 'bun';
  external: string[];
}> = [
  { entry: './src/index.ts', outName: 'index.js', target: 'node', external: babelExternals },
  { entry: './src/runtime/carrier-loader.ts', outName: 'runtime.js', target: 'browser', external: [] },
  { entry: './src/plugins/vite.ts', outName: 'vite.js', target: 'node', external: babelExternals },
  { entry: './src/plugins/bun.ts', outName: 'bun.js', target: 'bun', external: babelExternals },
  { entry: './src/cli.ts', outName: 'cli.js', target: 'bun', external: babelExternals },
];

for (const t of targets) {
  const res = await Bun.build({
    entrypoints: [t.entry],
    outdir: './dist',
    naming: t.outName,
    target: t.target,
    format: 'esm',
    external: t.external,
    minify: false,
  });

  if (!res.success) {
    console.error(`Build failed for ${t.entry}:`, res.logs);
    process.exit(1);
  }
  console.log(`[build] ${t.entry} -> dist/${t.outName} (${t.target})`);
}
