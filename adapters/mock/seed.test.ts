import Ajv2020 from 'ajv/dist/2020';
import { describe, expect, it } from 'vitest';
import protocolSchema from '../../packages/protocol/schema/protocol.schema.json';
import catalog from './catalog.json';
import seedSchema from './seed.schema.json';
import users from './users.json';

const ajv = new Ajv2020({ strict: true, allErrors: true });
ajv.addKeyword('tsType');
ajv.addSchema(seedSchema).addSchema(protocolSchema);
const validate = (ref: string, data: unknown) => {
  const v = ajv.getSchema(ref);
  if (!v) throw new Error(`no schema ${ref}`);
  return { ok: v(data), errors: JSON.stringify(v.errors) };
};

const unique = (xs: string[]) => new Set(xs).size === xs.length;

// specs/technical/003-party-service.md §10
describe('catalog.json', () => {
  it('matches the seed schema', () => {
    const { ok, errors } = validate(`${seedSchema.$id}#/$defs/Catalog`, catalog);
    expect(ok, errors).toBe(true);
  });

  it('has ~8 titles with unique ids', () => {
    expect(catalog.length).toBeGreaterThanOrEqual(8);
    expect(unique(catalog.map((t) => t.id))).toBe(true);
  });

  it('has at least one partyEnabled: false and one minAge: 18 title', () => {
    expect(catalog.some((t) => !t.partyEnabled)).toBe(true);
    expect(catalog.some((t) => t.minAge === 18)).toBe(true);
  });

  it('projects onto the protocol Content type (002 §1.3)', () => {
    // Content is metadata only; playbackUrl is served per viewer (003 §9d).
    for (const { id, title, durationMs, posterUrl } of catalog) {
      const { ok, errors } = validate(`${protocolSchema.$id}#/$defs/Content`, {
        id, title, durationMs, posterUrl,
      });
      expect(ok, `${id}: ${errors}`).toBe(true);
    }
  });
});

describe('users.json', () => {
  it('matches the seed schema', () => {
    const { ok, errors } = validate(`${seedSchema.$id}#/$defs/Users`, users);
    expect(ok, errors).toBe(true);
  });

  it('has unique userIds and emails', () => {
    expect(unique(users.map((u) => u.userId))).toBe(true);
    expect(unique(users.map((u) => u.email))).toBe(true);
  });

  it('has a subscriber, a non-subscriber, an ADMIN, and holdout users', () => {
    const regular = users.filter((u) => u.role === 'USER');
    expect(regular.some((u) => u.isSubscriber)).toBe(true);
    expect(regular.some((u) => !u.isSubscriber)).toBe(true);
    expect(users.some((u) => u.role === 'ADMIN')).toBe(true);
    expect(users.some((u) => u.inHoldout)).toBe(true);
  });

  it('has a user under 18 for the age-restriction negative case', () => {
    expect(users.some((u) => u.role === 'USER' && u.age < 18)).toBe(true);
  });
});
