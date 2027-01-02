import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { transform } from 'esbuild';

async function collectJs(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectJs(full)));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      files.push(full);
    }
  }
  return files;
}

const dist = path.resolve('server/dist');
const files = await collectJs(dist);
for (const file of files) {
  const code = await readFile(file, 'utf8');
  const result = await transform(code, {
    loader: 'js',
    format: 'esm',
    target: 'node20',
    minify: true,
    legalComments: 'none',
  });
  await writeFile(file, result.code);
}
console.log(`[minify] ${files.length} files`);
