import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile } from 'json-schema-to-typescript';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export const schemaPath = join(root, 'schema/protocol.schema.json');

const BANNER = `/* eslint-disable */
/**
 * GENERATED from schema/protocol.schema.json — do not edit by hand.
 * Regenerate: npm run generate -w @watch-party/protocol
 */`;

/** Returns the TypeScript source generated from the protocol schema. */
export async function generateTypes() {
  const schema = JSON.parse(await readFile(schemaPath, 'utf8'));
  return compile(schema, 'Protocol', {
    bannerComment: BANNER,
    unreachableDefinitions: true,
    additionalProperties: false,
    strictIndexSignatures: true,
    format: true,
    style: { singleQuote: true },
  });
}
