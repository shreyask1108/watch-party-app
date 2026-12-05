# adapters/mock

Seed data for the mocked external ports (`specs/technical/000-architecture.md` §9,
`specs/technical/003-party-service.md` §10). Services load these files behind
their `CatalogPort`, `IdentityPort`, and `EntitlementPort` mock adapters,
selected by `ADAPTERS=mock`.

| File | Contents |
|---|---|
| `catalog.json` | 8 titles. Public test HLS streams and Blender open movies only. Negative cases: `elephants-dream` (`partyEnabled: false`), `tears-of-steel` (`minAge: 18`), `dark-truths` (region `US` only) |
| `users.json` | `u_asha`, `u_ravi` subscribers; `u_kabir` non-subscriber; `u_meera`, `u_dev` non-subscribers in holdout; `u_teen` (age 15, for age-restriction tests); `u_admin` (`ADMIN`). Every user has `region` and `age`, read through `IdentityPort` and never stored by services |
| `seed.schema.json` | Shape of both files, checked by `seed.test.ts` |

Emails exist only here, in the mock identity data, and never in service tables.
Posters are neutral placeholders.

Test: `npm test -w @watch-party/mock-adapters`
