import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import Ajv2020 from 'ajv/dist/2020';
import { describe, expect, it } from 'vitest';
import { generateTypes } from '../scripts/codegen.mjs';

const root = join(__dirname, '..');
const read = (p: string): unknown => JSON.parse(readFileSync(join(root, p), 'utf8'));

interface Ref { $ref: string }
interface Schema { $defs: Record<string, { oneOf?: Ref[] }> }
const schema = read('schema/protocol.schema.json') as Schema;

const ajv = new Ajv2020({ strict: true, allErrors: true });
ajv.addKeyword('tsType');
ajv.addSchema(schema);
const validator = (def: string) => {
  const v = ajv.getSchema(`${String((schema as { $id?: string }).$id)}#/$defs/${def}`);
  if (!v) throw new Error(`no $def ${def}`);
  return v;
};
const validateAny = ajv.compile({ $ref: (schema as { $id?: string }).$id });

const unionMembers = (union: string): string[] =>
  (schema.$defs[union]?.oneOf ?? []).map((r) => r.$ref.replace('#/$defs/', ''));

const fixturesIn = (dir: string): Map<string, unknown[]> =>
  new Map(
    readdirSync(join(root, 'fixtures', dir)).map((f) => [
      f.replace(/\.json$/, ''),
      read(join('fixtures', dir, f)) as unknown[],
    ]),
  );

describe('protocol schema ↔ TypeScript', () => {
  it('src/generated.ts is exactly what the schema generates', async () => {
    const committed = readFileSync(join(root, 'src/generated.ts'), 'utf8');
    expect(committed).toBe(await generateTypes());
  });
});

describe.each([
  ['client', 'ClientMessage'],
  ['server', 'ServerMessage'],
])('%s fixtures', (dir, union) => {
  const fixtures = fixturesIn(dir);

  it(`has a fixture for every ${union} member and nothing else`, () => {
    expect([...fixtures.keys()].sort()).toEqual(unionMembers(union).sort());
  });

  it.each([...fixtures])('%s fixtures are valid against their $def and the union', (def, examples) => {
    expect(examples.length).toBeGreaterThan(0);
    for (const msg of examples) {
      const v = validator(def);
      expect(v(msg), JSON.stringify(v.errors)).toBe(true);
      expect(validator(union)(msg)).toBe(true);
      expect(validateAny(msg)).toBe(true);
    }
  });
});

describe('invalid messages are rejected', () => {
  const invalid = read('fixtures/invalid.json') as { why: string; message: unknown }[];

  it.each(invalid.map((x) => [x.why, x.message] as const))('%s', (_why, message) => {
    expect(validateAny(message)).toBe(false);
  });

  it('SNAPSHOT with more than 50 chat messages', () => {
    const [snapshot] = fixturesIn('server').get('SnapshotMessage') as Record<string, unknown>[];
    const chat = { msgId: 'm', clientMsgId: 'c', userId: 'u', displayName: 'U', text: 't', serverTs: 0 };
    expect(validateAny({ ...snapshot, chat: Array(50).fill(chat) })).toBe(true);
    expect(validateAny({ ...snapshot, chat: Array(51).fill(chat) })).toBe(false);
  });
});
