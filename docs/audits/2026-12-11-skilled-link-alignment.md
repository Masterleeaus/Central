# Skilled link-assertion alignment audit (issue #71)

Date: 2026-12-11
Central contract: `docs/LINKING.md`, verifier `packages/control-plane/src/link-assertion.ts`
Skilled checked read-only at commit `b0a883d` (`/home/user/masterleeaus/skilled`). Earlier Central notes cite Skilled commit `95935bb`. This audit compared the current Skilled files with Central's copies. It did not check the older `95935bb` content.

## Result

The wire rules agree. Every boundary value Skilled tests (token lifetime, nonce length, identifier length, kid length, claim names, header fields, forbidden claims) matches Central's verifier. Skilled's recorded vector is accepted by Central's verifier.

Five things do not line up, and the key-format and kid points need owner or operator action before live linking. Nothing in Skilled was changed.

## Checked and matching

- Header: `alg` `EdDSA`, `typ` `titan-link+jwt`, `kid` only. Skilled: `apps/backend/src/modules/auth/central-link-assertion.ts`. Central: `packages/control-plane/src/link-assertion.ts`.
- Claims: `iss` `lms`, `aud` `titan-central`, `sub`, `org`, `lu`, `la`, `nonce`, `iat`, `exp`. Same names on both sides. No forbidden claim is emitted.
- Lifetime: integer 1 to 300 seconds. Skilled default 120. Central rejects 0, 301 and fractional values.
- Identifiers: `^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$` on both sides.
- Nonce: 22 to 128 base64url characters on both sides.
- Kid: 1 to 64 characters from `[A-Za-z0-9._-]` on both sides.
- Fixtures: all 26 files `apps/backend/src/tests/fixtures/central-link-assertions/LA-*.json` are byte-identical to `packages/control-plane/test/fixtures/skilled-link-assertions/LA-*.json`.
- Canonical file: `apps/backend/src/tests/fixtures/central-link-assertion-vectors/central-canonical-lms.json` is byte-identical to `packages/control-plane/test/fixtures/skilled-link-assertions/canonical-signed.json`.
- Recorded vector: `apps/backend/src/tests/fixtures/central-link-assertion-vectors/LMS-LA-V01.json` verifies under Central's verifier. Result: product `lms`, issued `2026-11-10T22:33:29Z`, expires two minutes later.

## Mismatches

1. Kid name differs between Skilled's own vectors.
   - `apps/backend/src/tests/fixtures/central-link-assertion-vectors/LMS-LA-V01.json` uses kid `lms-2026-11`.
   - `apps/backend/src/tests/fixtures/central-link-assertions/` and `central-canonical-lms.json` use kid `skilled-key-2026`.
   - Central's `docs/LINKING.md` (Skilled fixture alignment section) expects `skilled-key-2026`.
   - Skilled must choose one production kid and use it in every vector. The Central operator must register the same kid.

2. Key format differs.
   - Skilled: `apps/backend/src/modules/auth/central-link-assertion.ts`, function `loadCentralLinkSigningOptions`. It reads a base64 PKCS#8 Ed25519 private key from `SKILLED_CENTRAL_LINK_SIGNING_KEY`. Also `deploy/central/runtime.env.example` lines 14 to 16.
   - Central: `packages/control-plane/src/link-assertion.ts`, function `indexKeySets`. It needs a public OKP JWK (`kty` OKP, `crv` Ed25519, `x` 32 bytes base64url), plus `kid` and `notBefore`. Also `docs/LINKING.md`, "Keys and rotation".
   - Skilled has no step that produces that public JWK. `docs/SKILLED-CENTRAL-LINK-ASSERTION.md` says only "register the public key". Skilled must document the JWK form and the kid it will sign with.

3. Skilled never runs Central's verifier or checks against Central's public key.
   - Skilled: `apps/backend/src/tests/central-link-assertion-conformance.test.ts` uses a copy of the wire rules (`wireViolation`), not Central's code. `apps/backend/src/tests/central-link-assertion.test.ts` signs with a random key on each run.
   - Central: `packages/control-plane/test/skilled-link-fixtures.test.mjs` runs the 26 cases through the real verifier. `packages/control-plane/test/fixtures/skilled-link-assertions/canonical-signed.json` holds the fixed public key.
   - Skilled must check its signer output against the canonical public key. Its clock (2026-11-09T02:00:00Z) and nonce (32 `a` characters) match Central's generator, so the header and claims bytes can be compared to the canonical token segments.

4. Stale Skilled paths and commit reference on the Central side.
   - `packages/control-plane/test/skilled-link-fixtures.test.mjs` cited `lms-main/apps/backend/...`. The real path is `apps/backend/src/modules/auth/central-link-assertion.ts`. Fixed in this change.
   - `docs/LINKING.md` cites Skilled commit `95935bb`. Current Skilled head is `b0a883d`. The fixtures match at both, so no change is needed, but the doc should be re-stamped when next updated.
   - Skilled's own `docs/SKILLED-CENTRAL-CONTRACT-ALIGNMENT.md` cites `lms-main/apps/backend/src/modules/auth/central/`. Skilled should correct it.

5. Issue text is out of date.
   - Issue #71 asks for LA-01 to LA-10. There are 26 fixtures in both repositories. Central's doc already says so. The issue should be corrected by its owner. Nothing to change in code.

## Not a wire mismatch, but Skilled must keep these

Fixtures LA-09 to LA-13 and LA-22 to LA-26 (account, organisation, member and company checks) are refused by Skilled's signer before signing. Central accepts a well-formed token for these cases, because Central cannot see Skilled's authority state. This is the open owner decision recorded in `docs/LINKING.md`. Skilled's three authority callbacks must stay in place.

## Runtime clock requirement

Central rejects an assertion whose `iat` is more than 30 seconds ahead of Central's clock. Skilled's signer uses its own clock with no check. Skilled hosts must keep their clocks within that window.

## What Skilled must change (summary)

- Pick one production kid and use it in every vector, including `LMS-LA-V01.json`.
- Document the public JWK form (`kty` OKP, `crv` Ed25519, `x`) and the kid that goes to Central.
- Add a test that checks Skilled's signer output against `canonical-signed.json`, not only the copied wire rules.
- Correct the `lms-main/` path in `docs/SKILLED-CENTRAL-CONTRACT-ALIGNMENT.md`.

## What Central changed

- New test `packages/control-plane/test/skilled-link-contract-pins.test.mjs` pins the audience, type, lifetime, skew, nonce, identifier, kid, header and claim boundaries against Central's verifier. It also accepts Skilled's recorded vector `packages/control-plane/test/fixtures/skilled-link-assertions/LMS-LA-V01.json` (public key and token only), and checks the replay refusal.
- Stale path fixed in `packages/control-plane/test/skilled-link-fixtures.test.mjs`.
- One paragraph added to `docs/LINKING.md` pointing at the new test and this audit.

## Tests run

- `node --test test/skilled-link-fixtures.test.mjs test/link-assertion.test.mjs test/skilled-link-contract-pins.test.mjs` in `packages/control-plane`: 69 tests, 69 pass.
- Full package build was not run (`npm test` runs `tsc`), to avoid a full compile on this machine. The new test imports the committed `dist/` build, which already exports every name it uses.

## Open owner decisions

- Whether Central should require more evidence for product-side authority, or accept the product signature as sufficient (LA-09 to LA-13, LA-22 to LA-26).
- Which kid is Skilled's production kid: `skilled-key-2026` or `lms-2026-11`.
