# Table inventory and company_id check (2026-12-10)

Issues: #43 (single database) and #140 (canonical company boundary).
Branch: agent/w3-20. Test: `tests/test_table_registry_inventory.py`.

## Scope decision

The registry is for the canonical chain, `database/migrations/`. The legacy chain, `migrations/`, is kept separate by `database/README.md` and is not in the registry. This audit checks the canonical chain against the registry, and lists the legacy tables separately below. Decided 2026-12-10, no owner question asked.

## Registry check (canonical chain)

- Canonical migrations create 10 tables. The registry has 10 rows. They match.
- No table is missing from the registry.
- No registry row lacks a creating migration.
- Allow-lists in the test are empty. No exceptions are needed today.
- The new test and the existing `tests/test_table_registry.py` both pass (11 tests).

## Tables still missing company_id

Canonical chain: 3 tables. All three are global by design, so no change is needed.
- `titan.companies` (the company root, its key is `id`)
- `titan.identities` (global identity)
- `titan.schema_migrations` (migration ledger)

Legacy chain (`migrations/`): 29 tables have no `company_id` column. These are not in the registry. Some may carry an organisation key instead. I did not check each table for that.
- Identity and org: `titan.identities`, `titan.organisations`, `titan.memberships`, `titan.entitlements`, `titan.local_account_links`
- Audit and provisioning: `titan.provisioning_audit`, `titan.activity_events`
- OIDC and sessions: `titan_oidc_login_states`, `titan_session_revocations`, `titan.titan_oidc_organisation_selections`, `titan.central_browser_sessions`, `titan.central_company_selection_states`, `titan.product_company_selection_states`
- Outbox: `titan.outbox_events`, `titan.outbox_event_audit`, `titan.outbox_processed_events`
- Feature flags: `titan.feature_flags`, `titan.feature_flag_history`
- Link checks: `titan.link_assertion_nonces`, `titan.link_reviews`, `titan.product_link_proof_nonces`
- Billing: `titan.billing_subscriptions`, `titan.billing_events`
- Onboarding: `titan.onboardings`, `titan.onboarding_product_results`, `titan.onboarding_events`
- Front desk: `titan.front_desk_sites`, `titan.front_desk_pairing_codes`, `titan.front_desk_request_nonces`

Total: 32 tables without a `company_id` column (3 canonical, 29 legacy).

## Method

- Parsed every `CREATE TABLE` in both chains with a regex.
- Checked each block for a `company_id` word.
- Narrow Python tests only. No full `tsc`, no npm install.

## Not verified

- Per-table key names in the legacy chain (`organisation_id` or similar).
- Whether the legacy chain should be brought into the registry. That is a decision for the owner.
