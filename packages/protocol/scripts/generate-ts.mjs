// Generates src/generated.ts from schema/protocol.schema.json.
// Usage: node scripts/generate-ts.mjs          (write)
//        node scripts/generate-ts.mjs --check  (exit 1 if stale)
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateTypes } from './codegen.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outPath = join(root, 'src/generated.ts');

const generated = await generateTypes();

if (process.argv.includes('--check')) {
  const current = await readFile(outPath, 'utf8').catch(() => '');
  if (current !== generated) {
    console.error('src/generated.ts is stale. Run: npm run generate -w @watch-party/protocol');
    process.exit(1);
  }
} else {
  await writeFile(outPath, generated);
}
