# Skilled service-decision alignment audit (issue #70)

Date: 2026-12-11
Central: branch agent/w5-19, Central contract doc docs/SKILLED-SERVICE-DECISION-CONTRACT-PASS18.md
Skilled: /home/user/masterleeaus/skilled at HEAD b0a883d (read only, not changed)

## Result

Central and Skilled agree on the path, the request and response field names, the status codes and the content type. Three mismatches remain. The most serious is the organisation ID in the response: Skilled refuses every Central allow, so the decision path fails closed until one side changes.

## Paths compared

Central route: POST /v1/integrations/academy/decision (apps/control-api/src/service-decision-handler.mjs).
Skilled client: apps/backend/src/modules/auth/central-decision-transport.ts, which sends to the operator-configured endpoint. The client refuses any endpoint whose path is not /v1/integrations/academy/decision.
Skilled fixture: apps/backend/src/tests/central-decision-transport.fixture.ts.

## Matches

- Path: both use /v1/integrations/academy/decision.
- Request fields: both use exactly applicationId, issuer, subject, organisationId, requestId.
- Request values: applicationId is academy, organisationId is a Central internal UUID from the operator registry, requestId is 32 to 128 characters of letters, digits, underscore and hyphen. Skilled generates 24 random bytes in base64url, which is 32 characters.
- Request content type: application/json. Skilled sends it; Central accepts it with or without charset=utf-8.
- Response envelope fields: issuer, subject, requestId, decision. Both sides require this exact set.
- Response decision fields: allowed, applicationId, organisationId, localUserId, localAccountId, membershipRevision, entitlementRevision, linkRevision. Both sides require this set. Central adds expiresAt (see mismatch 3).
- Response content type: application/json; charset=utf-8. Skilled strips the charset before checking, so it matches.
- Status codes: Skilled treats anything other than 200 as no decision. Central returns 400, 401, 403 and 503 with error bodies and no decision. 404 and 405 come from the router or the method check and also mean no decision in Skilled.
- Headers: Central sends cache-control no-store. Skilled sends cache-control no-store.

## Mismatches

1. Organisation ID in the 200 response (blocking).
   Central: service-decision-access.mjs returns decision.organisationId as the Logto organisation ID (org.logtoOrganisationId). The contract doc says the same.
   Skilled: central-decision-transport.ts refuses the response unless decision.organisationId equals the Central UUID it sent in the request.
   Effect: every Central allow is refused by Skilled. Skilled fails closed.
   Decision recorded 2026-12-11: the contract doc is the source, so the Logto organisation ID stays in the response. Skilled must change its check. It should compare the response with its own operator-mapped Logto organisation ID, not with the Central UUID.

2. Bearer token characters (Skilled must change).
   Central: service-decision-auth.mjs accepts only the pattern [A-Za-z0-9_.-] with 32 to 1024 characters. Anything else gets 401 before any decision.
   Skilled: checks only length 32 to 1024 and no carriage return or line feed. A token with other characters passes Skilled and fails Central with 401.
   Decision recorded 2026-12-11: Skilled must generate or validate its credential with the Central character set.

3. expiresAt (Skilled must change).
   Central: always sends decision.expiresAt, which is issue time plus exactly 300 seconds, in millisecond RFC 3339 UTC.
   Skilled: accepts expiresAt only as an optional key. It checks the format and the 300 second bound, then strips the field.
   The contract doc says expiresAt is required on every 200. Skilled should make it required so that a 200 without it is refused.

## Stale items (not a mismatch today)

The contract doc section "Skilled alignment (issue #70)" and the test apps/control-api/test/service-decision-skilled-contract.test.mjs were written against Skilled commit 95935bb. That commit used a different path (/internal/academy/access-decision) and did not send organisationId or accept expiresAt. Skilled HEAD b0a883d already uses the Central path, sends organisationId and accepts expiresAt. The old gap tests still pass because they copy the old Skilled rules. The contract doc section should be updated when the Skilled changes land. This audit did not edit that doc.

## Tests added

apps/control-api/test/service-decision-fields.test.mjs pins:
- the five request fields, and that any extra, missing or malformed field returns 400 before a decision is made;
- the request ID and subject limits, and the applicationId and issuer checks;
- the response envelope and decision field sets, with the echoed issuer, subject and requestId;
- that decision.organisationId is the Logto organisation ID;
- the expiresAt format and the exact 300 second expiry;
- the response headers;
- the status codes 400, 401, 403, 404, 405, 503 and their error bodies;
- the bearer character rule;
- two gap tests that copy Skilled HEAD rules for mismatches 1 and 2, so they stay visible until Skilled changes.

No live credential or network beyond loopback is used.

## What Skilled must change

1. Accept decision.organisationId as the Logto organisation ID that Central returns. Compare it with the operator-mapped Logto ID, not the Central UUID.
2. Restrict the bearer credential to [A-Za-z0-9_.-] with 32 to 1024 characters, matching Central.
3. Require decision.expiresAt on every 200 response. Keep the format and 300 second checks.
4. Update Skilled's own tests, which still use a decision fixture whose organisationId is the Central UUID.

Central needs no code change for these items. The gap tests in service-decision-fields.test.mjs should be inverted when Skilled ships.
