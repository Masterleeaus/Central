# Runbook: link-assertion public keys (onboard, verify, roll over, revoke)

Issue #101. Applies to the Ed25519 key each product uses to sign link assertions.
Products: `sorted`, `supercharged`, `lms`, `scheduled`.

This runbook is for the platform operator. It covers the key only. The rules behind it are in `docs/LINKING.md` ("Keys and rotation").

## 0. Ground rules

- Central never generates, receives or stores a product's private key. Only the public JWK is ever handled.
- A public key is never sent in a link assertion, a request body or a token header. Send it through the owner's normal channel.
- Key material never goes into this repository, a ticket, a chat or a log. Only the file on the host holds the key set.
- Keys are read once, at startup. Every change below ends with a restart of Central.

## 1. Where the key set lives

Central reads one of two settings. Set at most one:

- `TITAN_LINK_KEYS_FILE`: the path to a JSON file on the host that holds all key sets.
- `TITAN_LINK_KEYS_JSON`: the same JSON, inline in the environment.

Unset means no key sets. Link provisioning is then off. A malformed setting stops Central at startup, and the error names the setting and the rule, never a value or a path.

Shape of one product's entry (values are placeholders):

```json
[
  { "productId": "sorted", "keys": [
      { "kid": "sorted-2026-01", "alg": "EdDSA",
        "jwk": { "kty": "OKP", "crv": "Ed25519", "x": "<public key, base64url>" },
        "notBefore": "2026-01-01T00:00:00.000Z" } ] }
]
```

Limits the loader enforces: up to 4 products, each listed once; 1 to 8 keys per product; `kid` is 1 to 64 letters, digits, `.`, `_` or `-`, unique within its product; `jwk` holds only `kty`, `crv` and `x`, so any private member (`d`) is refused.

## 2. Onboard a product key

1. The product generates an Ed25519 key pair on its side and keeps the private key there.
2. The product sends the operator only the public JWK (`kty`, `crv`, `x`) and its planned `kid`.
3. Check the JWK by hand. `kty` is `OKP`, `crv` is `Ed25519`, `x` decodes to 32 bytes, and there is no `d` member. Check that the `kid` is new for that product.
4. Verify the fingerprint (section 3). Do this before the key goes into the file.
5. Add one entry to the product's set in the file named by `TITAN_LINK_KEYS_FILE`. Set `notBefore` to the time you add it, or earlier.
6. Restart Central. Startup validation rejects any bad entry, so a bad key stops the start instead of linking silently.
7. Only after the restart, the product signs its first assertion with the new `kid`.

## 3. Verify the key (fingerprint check)

The product and the operator each compute a fingerprint of the public JWK. The product states its value through a second channel, such as a call or a message to a known contact. The operator compares the two values before step 5 of section 2. A mismatch means stop: the key may have been swapped in transit.

Fingerprint used here: the RFC 7638 JWK thumbprint. It is the SHA-256 of the JSON members `crv`, `kty`, `x` (in that order, no spaces), encoded base64url. Save the public JWK to a file, then run:

```sh
node -e 'const c=require("crypto");const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(c.createHash("sha256").update(JSON.stringify({crv:j.crv,kty:j.kty,x:j.x})).digest("base64url"))' /path/to/public-jwk.json
```

The output is a short public value, not key material. Central's code does not check the fingerprint. This is a manual step. Record the check in the operator log with the product, the `kid` and the date.

## 4. Roll over to a new key (no failed link)

The overlap window is the time both keys verify. Assertions last at most 300 seconds (`LINK_ASSERTION_MAX_LIFETIME_SECONDS`).

1. Add the new key with its own `kid` and a `notBefore` no later than the first assertion signed with it (section 2, steps 1 to 6). Keep the old key in place.
2. Restart Central. Both keys now verify.
3. The product switches its signing `kid` to the new one.
4. Wait at least 5 minutes after the product last signed with the old `kid`.
5. Set `notAfter` on the old key to a time at least 5 minutes after that. Restart Central. The planner `retireLinkKey` in `apps/control-api/src/link-key-rotation.mjs` refuses a `notAfter` less than 300 seconds away, and refuses retirement unless another key is already in effect.
6. After the old `kid` has been unused for a while, remove its entry in a later change. Keep the entry until no product signs with it.

Once `notAfter` passes, assertions under the old `kid` fail with `key_inactive`. A key with a `notBefore` in the future fails the same way until that time.

## 5. Retire a key (revoke)

Use this when a key is lost or exposed, or when the product is no longer trusted.

1. Set `notAfter` on the key to the current time. The planner with `compromise` does this with no successor needed. Restart Central. New assertions under that key are refused.
2. Review every link made with that key during the exposure window. Revoking existing links is a separate decision. Key retirement does not revoke them.
3. If the product needs a new key, add it with section 2. The product then signs with the new `kid`.

## 6. Checks that prove the rules

Each check below is an existing test. Run only the narrow ones.

- Unknown `kid` is rejected (`unknown_key`): `packages/control-plane/test/link-assertion.test.mjs`.
- Retired `kid` is rejected (`key_inactive`), and a key is refused before its `notBefore`: the "key rotation" test in `packages/control-plane/test/link-assertion.test.mjs`.
- Rotation planner steps and the 300-second rule: `apps/control-api/test/link-key-rotation.test.mjs`.
- Malformed key sets fail startup, and the setting names are checked: `apps/control-api/test/link-key-config.test.mjs`.
- This runbook names every setting the code reads, and holds no key material: `apps/control-api/test/link-key-runbook.test.mjs`.

Run with: `cd apps/control-api && node --test test/link-key-runbook.test.mjs test/link-key-config.test.mjs test/link-key-rotation.test.mjs`

## 7. Not done yet

- One checked place that lists which product holds which `kid`. Today this is a host-side record. Central keeps keys only in the operator file.
- Automatic fingerprint check. Section 3 is manual.
- Central does not reload keys while running. Every change needs a restart.
