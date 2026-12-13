# Go live: one login for every app

This is the short path from "code on GitHub" to "people sign in once at Central and every app trusts it".
It collects the steps from [OPERATIONS.md](OPERATIONS.md), the [PASS15 runbook](../docs/records/pass/PASS15_DEPLOYMENT_RUNBOOK.md)
and the Logto setup tool in [`tools/logto-provision`](../tools/logto-provision/). Nothing here has been run against a
live server from this repository. How each app plugs in afterwards is in [Connect your apps](../docs/CONNECT_YOUR_APPS.md).

Labels: **[root]** runs as root (or with `sudo`) on the Central server. **[admin]** is done by you in a browser,
for example the Logto console. Every block is meant to be pasted as a whole.

## What you need first

- Two addresses, never swapped (docs/CONNECT_YOUR_APPS.md): Logto's issuer is `https://auth.titanzero.io/oidc`
  (`TITAN_OIDC_ISSUER`), and Central's own address is `https://titanzero.pro` (`TITAN_CENTRAL_BROWSER_ORIGIN`, and
  `TITAN_CENTRAL_ORIGIN` in each app's file).
- Logto running at your auth domain (the repo assumes `https://auth.titanzero.io`), pinned to
  [v1.45.0](logto-upstream.pin.json), with its own PostgreSQL database (owner decision 2026-12-13: Logto keeps its own database; all the apps share one other database). Logto needs PostgreSQL 14 or newer. The host's PostgreSQL 13 is too old, so keep Logto's database on the PostgreSQL 17 container or upgrade the host first.
- One PostgreSQL database shared by Central and every app, each with its own restricted role, separate from Logto's
  (owner decision 2026-12-13, [ADR-010](../TITAN_ARCHITECTURE_DECISIONS.md)). Role rules are in
  [database/README.md](../database/README.md).
- DNS and TLS for Central (`titanzero.pro` in the examples) and for each app's own domain.
- Node.js 22 on the Central server, and this repository checked out at a release path. The blocks use
  `/opt/titan-central/current`. Change `APP=` if yours differs.

## Step 1 [admin]: one setup key in Logto

The setup tool creates every other Logto entry for you. It needs one key to do that.

1. In the Logto console, open **Applications**, choose **Create application**, then **Machine-to-machine**.
   Name it `Titan Central setup`.
2. On its **Roles** tab, assign the built-in role that grants **Logto Management API access**.
3. Keep the page open. You need its **App ID** and **App secret** in step 2.
4. Open **API resources** and note the indicator of **Logto Management API**. On self-hosted Logto it is
   usually `https://default.logto.app/api`.

## Step 2 [root]: settings file and keys

This creates `/etc/titan-central/central.env` (root only) if it is not there yet, fills in a fresh login-state key,
and opens the file so you can paste the values from step 1.

```sh
APP=/opt/titan-central/current
install -d -o root -g root -m 0700 /etc/titan-central
[ -f /etc/titan-central/central.env ] || install -o root -g root -m 0600 "$APP/deploy/env.example" /etc/titan-central/central.env
if grep -q '^TITAN_OIDC_STATE_KEY=REPLACE_ME$' /etc/titan-central/central.env; then
  KEY="$(openssl rand -base64 32)"
  sed -i "s|^TITAN_OIDC_STATE_KEY=REPLACE_ME\$|TITAN_OIDC_STATE_KEY=${KEY}|" /etc/titan-central/central.env
  unset KEY
fi
chmod 0600 /etc/titan-central/central.env
install -o root -g root -m 0600 "$APP/deploy/logto-provision.example.json" /etc/titan-central/logto-provision.json
nano /etc/titan-central/central.env
```

In the editor, set these lines and save:

| Setting | Value |
|---|---|
| `TITAN_CENTRAL_DATABASE_URL` | The Central database address with its restricted role |
| `TITAN_LOGTO_MANAGEMENT_ORIGIN` | Your Logto address with no path, for example `https://auth.titanzero.io` |
| `TITAN_LOGTO_M2M_CLIENT_ID` | The App ID from step 1 |
| `TITAN_LOGTO_M2M_CLIENT_SECRET` | The App secret from step 1 |
| `TITAN_LOGTO_MANAGEMENT_RESOURCE` | The Management API indicator from step 1 |
| `TITAN_OPERATOR_ORGANISATION_ID` and `TITAN_OPERATOR_ROLE_IDS` | Your operator IDs, or delete both lines to keep the admin pages off. A `REPLACE_ME` left there stops Central on purpose. |

Leave the other `REPLACE_ME` lines. Step 4 fills them in.

If an app does not live at the example address, edit `/etc/titan-central/logto-provision.json` too
(`nano /etc/titan-central/logto-provision.json`). Remove any app you are not launching yet. Field (Sorted), Desk
(Supercharged) and Academy (Skilled) must be listed together or not at all. The example lists all six apps at the
decided addresses in `deploy/hostnames.json`. The Synced and Solo addresses (`app.syncedat.work`, `app.soloat.work`)
are reversible defaults: change them in both files if the owner picks others. Front Desk is not listed: WordPress sites
connect by site pairing (Step 9).

## Step 3 [root]: build and preview the Logto setup

```sh
APP=/opt/titan-central/current
cd "$APP" && npm ci && npm run build
node tools/logto-provision/cli.mjs --config /etc/titan-central/logto-provision.json --env-file /etc/titan-central/central.env --check
```

`--check` signs in to Logto with the setup key, changes nothing, and lists what it would create. Exit code 2 means
there is work to do, which is expected the first time. If it says the sign-in failed, recheck the four Logto values
from step 2.

## Step 4 [root]: create the Logto entries and fill in the settings

```sh
APP=/opt/titan-central/current
cd "$APP"
node tools/logto-provision/cli.mjs --config /etc/titan-central/logto-provision.json --env-file /etc/titan-central/central.env --apply --out-dir /etc/titan-central/logto
node tools/logto-provision/merge-env.mjs /etc/titan-central/central.env /etc/titan-central/logto/central.env
node tools/logto-provision/cli.mjs --config /etc/titan-central/logto-provision.json --env-file /etc/titan-central/central.env --check
ls -l /etc/titan-central/logto
```

What this does:

- Creates, in Logto, the Central sign-in app, one sign-in app per product (redirect `/auth/titan/<id>/callback`;
  after sign-out the app root and `/auth/titan/<id>/logout`), one service key per product with the scopes
  `service:call` and `config:read`, the matching API resources (audiences) and roles. Running it again changes
  nothing, and fixes redirect addresses that drifted.
- Writes into `/etc/titan-central/logto/` (directory 0700, files 0600, never printed):
  - `central.env`: issuer, audiences, product and launcher addresses, trusted origins, the Central sign-in client,
    and one company hand-back key per app (used only once `TITAN_CENTRAL_HANDBACK_ENABLED=1`).
  - `outbox-worker.env`: one session sign-out route secret per app, generated on this server at run time, and the
    inbound path of each app that has published one. Generate the per-company routes with
    `node tools/outbox-routes/cli.mjs` (docs/CONNECT_YOUR_APPS.md, "Ending sessions when access ends").
  - `<product>.env`, one per app (`sorted.env`, `supercharged.env`, `lms.env`, `scheduled.env`, `synced.env`,
    `solo.env`): product id, Central address, issuer, client id and secret, redirect and sign-out addresses,
    audience, service key, the session sign-out secret (same value as in `outbox-worker.env`), the company hand-back
    key (same value as in `central.env`), and the application
    id Central expects on signed account links. The link signing key is not in it: each app makes its own key pair
    and gives Central only the public key (docs/LINKING.md).
  A second run keeps every saved secret.
- Merges the Central values into `/etc/titan-central/central.env`, keeping a dated `.bak-` copy.
- The last `--check` should report nothing left to do.

## Step 5 [root]: database

Back up first, preview, then apply. Replace the backup path if you keep backups elsewhere.

```sh
APP=/opt/titan-central/current
DB="$(sed -n 's/^TITAN_CENTRAL_DATABASE_URL=//p' /etc/titan-central/central.env)"
pg_dump --format=custom --file="/root/titan-central-$(date +%Y%m%d%H%M).dump" "$DB"
python3 "$APP/tools/migrate.py" --database-url "$DB" --migrations-dir "$APP/migrations" --dry-run
read -r -p "Apply these migrations? Type yes: " OK
[ "$OK" = yes ] && python3 "$APP/tools/migrate.py" --database-url "$DB" --migrations-dir "$APP/migrations"
unset DB OK
```

The block stops and asks before it applies anything. Read the dry run first. If it lists something unexpected, answer
no and check [database/README.md](../database/README.md) and [#140](https://github.com/Masterleeaus/Central/issues/140).

## Step 6 [root]: start Central

Render the service file from [central.service](central.service). This uses a `titan-central` service account and the
system Node. Change them if yours differ.

```sh
APP=/opt/titan-central/current
id titan-central >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin titan-central
sed -e "s|__SERVICE_USER__|titan-central|g" -e "s|__SERVICE_GROUP__|titan-central|g" \
    -e "s|__APP_DIR__|$APP|g" -e "s|__NODE_BIN__|$(command -v node)|g" \
    "$APP/deploy/central.service" > /etc/systemd/system/titan-central.service
grep -n '__' /etc/systemd/system/titan-central.service || echo "service file complete"
systemctl daemon-reload
systemctl enable --now titan-central.service
sleep 3
systemctl --no-pager status titan-central.service
curl --fail http://127.0.0.1:3102/healthz
```

Then put the reverse proxy in front with rate limits, using [proxy/README.md](proxy/README.md). Central only listens
on `127.0.0.1`.

## Step 7 [root]: turn on the Central sign-in page

The Central sign-in page stays off ("not found") until you turn it on. It needs one more connection,
`TITAN_CENTRAL_SHARED_DATABASE_URL`: the role that reads `titan.companies` and the company resolver in the shared
database. Central and every app use that one database, each with its own role; only Logto has its own database
(owner decision 2026-12-13, [ADR-010](../TITAN_ARCHITECTURE_DECISIONS.md)). The schema and roles are in
[database/README.md](../database/README.md) and tracked in [#140](https://github.com/Masterleeaus/Central/issues/140).
Central refuses to start with the page on if that connection is missing or the schema is not set up, so turn it on in
staging first.

Open the settings file, set `TITAN_CENTRAL_SHARED_DATABASE_URL` to that role's address (remove the `#` in front),
save, then run the rest:

```sh
nano /etc/titan-central/central.env
sed -i 's|^#\? \?TITAN_CENTRAL_BROWSER_ENABLED=.*|TITAN_CENTRAL_BROWSER_ENABLED=1|' /etc/titan-central/central.env
grep -q '^TITAN_CENTRAL_BROWSER_ENABLED=1$' /etc/titan-central/central.env || echo 'TITAN_CENTRAL_BROWSER_ENABLED=1' >> /etc/titan-central/central.env
systemctl restart titan-central.service
sleep 3
systemctl --no-pager status titan-central.service
curl --fail http://127.0.0.1:3102/healthz
```

If the service does not start, `journalctl -u titan-central.service --since "5 min ago"` names the missing setting.
To turn the page off again, change the line to `TITAN_CENTRAL_BROWSER_ENABLED=0` and restart.

## Step 8 [admin]: first real sign-in

1. Open `https://titanzero.pro/auth/central/start` (or your Central address) and sign in with a test account.
2. Open one app and use its "Sign in with Central" button. It should not ask for a password again.
3. Sign out in one app and confirm the others ask you to sign in again.
4. Sign out of Central, then sign in with an account that belongs to two companies. Central must show the list of
   both companies and ask you to choose. Choose the second one, sign out, and sign in again: the company you chose
   last is now first on the list and already selected. (This order needs `TITAN_CENTRAL_REMEMBER_LAST_COMPANY=1` in
   `/etc/titan-central/central.env`, migration 0042 from Step 5, and a restart. With it off the list still shows,
   in its usual order.)

## Step 8a [root]: turn on global sign-out

Global sign-out (issue [#6](https://github.com/Masterleeaus/Central/issues/6)) ends the person's sessions in every
app and at Logto. It needs Step 7 done, migration 0035 (Step 5 applies it), and the post-logout address
`https://titanzero.pro/auth/titan/signed-out`, which the setup tool registered in Logto in Step 4. The proxy
templates already publish `/auth/titan/global-logout` and `/auth/titan/signed-out`. This block sets both lines,
restarts Central and checks the two routes on the host:

```sh
F=/etc/titan-central/central.env
for LINE in TITAN_GLOBAL_LOGOUT_ENABLED=1 TITAN_GLOBAL_LOGOUT_POST_URI=https://titanzero.pro/auth/titan/signed-out; do
  NAME="${LINE%%=*}"
  grep -q "^#\? *${NAME}=" "$F" || echo "# ${NAME}=" >> "$F"
  sed -i "s|^#\? *${NAME}=.*|${LINE}|" "$F"
done
unset F LINE NAME
systemctl restart titan-central.service
sleep 3
systemctl --no-pager status titan-central.service
curl --fail http://127.0.0.1:3102/healthz
curl -sS -o /dev/null -w 'global-logout GET: %{http_code} (expect 405)\n' http://127.0.0.1:3102/auth/titan/global-logout
curl -sS -o /dev/null -w 'global-logout POST, no origin: %{http_code} (expect 403)\n' -X POST http://127.0.0.1:3102/auth/titan/global-logout
curl -sS -o /dev/null -w 'signed-out, no state: %{http_code} (expect 400)\n' http://127.0.0.1:3102/auth/titan/signed-out
```

If the service does not start, `journalctl -u titan-central.service --since "5 min ago"` names the missing setting
(usually a product origin or `TITAN_OIDC_STATE_KEY`). Products allowed to send the sign-out are `TITAN_FIELD_ORIGIN`,
`TITAN_DESK_ORIGIN`, `TITAN_ACADEMY_ORIGIN`, and `TITAN_SCHEDULED_ORIGIN`, `TITAN_SYNCED_ORIGIN` and `TITAN_SOLO_ORIGIN`
when set. To turn it off, set `TITAN_GLOBAL_LOGOUT_ENABLED=0` and restart.

Then [admin] repeat Step 8 item 3: sign in, open two apps, sign out in one, and confirm the other asks you to sign in
again. Known gap (#6): the route accepts a POST only from a listed app origin with `Sec-Fetch-Site` same-origin or
same-site. With Central at `titanzero.pro` and the apps on their own domains, a browser POST from an app page is
cross-site and is refused with 403, so until that is changed each app's own sign-out is what you see here. Record the
result in #6.

## Optional [root]: turn on the company admin page

The company admin page at `https://titanzero.pro/central/admin` lets each company's administrators see their own
people and which apps each person can use, invite someone by email, change a role, and suspend or remove someone.
The platform owner sees every company there, read only. It stays off until you turn it on. It needs Step 7 done,
migration 0043 applied (Step 5 applies it), the operator settings (`TITAN_OPERATOR_*`, `TITAN_LOGTO_*`) and
`TITAN_TENANT_ADMIN_ROLE_IDS` set. Central refuses to start with the page on if any of these is missing.

Logto sends the invitation emails, so first, in the Logto console [admin]:

1. Connectors > Email and SMS: add an email connector (for example SMTP) and send its test email.
2. In that connector's templates, add one for the usage type `OrganizationInvitation`. Put `{{link}}` in the body:
   it is the link to Central's sign-in.
3. Sign-in experience: allow sign-up and sign-in with email and a verification code, so invited people can sign in
   without a password being set for them.
4. Give each company owner or admin the Logto organisation role listed in `TITAN_TENANT_ADMIN_ROLE_IDS`.

Without an email connector Logto refuses the invitation; the page then says so and nothing is saved.

Then turn the page on [root]:

```sh
sed -i 's|^#\? \?TITAN_CENTRAL_ADMIN_ENABLED=.*|TITAN_CENTRAL_ADMIN_ENABLED=1|' /etc/titan-central/central.env
grep -q '^TITAN_CENTRAL_ADMIN_ENABLED=1$' /etc/titan-central/central.env || echo 'TITAN_CENTRAL_ADMIN_ENABLED=1' >> /etc/titan-central/central.env
systemctl restart titan-central.service
sleep 3
systemctl --no-pager status titan-central.service
curl --fail http://127.0.0.1:3102/healthz
```

Check it [admin]: sign in as a company administrator, open "Company admin" on the products page, invite a test
address and confirm the email arrives. The person shows as Invited until they first sign in at Central, then Active.
To turn the page off, change the line to `TITAN_CENTRAL_ADMIN_ENABLED=0` and restart.

## Optional [root]: turn on onboarding

Onboarding (`/v1/onboarding`) lets a new company start, prove its owner, and have the operator create its access to
the apps it chose. It stays off until you turn it on. It needs the operator settings (`TITAN_OPERATOR_*`,
`TITAN_LOGTO_*`), link keys (`TITAN_LINK_KEYS_FILE` or `TITAN_LINK_KEYS_JSON`) and migrations 0017, 0039, 0045 and
0046 (Step 5 applies them). Scheduled, Synced and Solo are offered only when that app's origin and audience are both
set. Central refuses to start with onboarding on if the operator settings, database or link keys are missing.

```sh
sed -i 's|^#\? \?TITAN_ONBOARDING_ENABLED=.*|TITAN_ONBOARDING_ENABLED=1|' /etc/titan-central/central.env
grep -q '^TITAN_ONBOARDING_ENABLED=1$' /etc/titan-central/central.env || echo 'TITAN_ONBOARDING_ENABLED=1' >> /etc/titan-central/central.env

## Optional [root]: privacy ledger and Smart Task routes

Both stay off until you turn them on, and both need migration 0047 (Step 5 applies it). Apps call them with the
service token from Step 4; the company always comes from that token. No app calls them yet, so leave them off until an
app's team asks. Central refuses to start with either on if a setting below is missing.

Privacy ledger (issue #158): apps record customer consent and the result of each data request. Production use is
still refused by the code until the legal review is done ([RETENTION.md](../docs/RETENTION.md), section 9).

```sh
f=/etc/titan-central/central.env
sed -i '/^#\? *TITAN_PRIVACY_LEDGER_\(ENABLED\|PRODUCTS\)=/d; /^# *TITAN_PRIVACY_LEDGER_RECEIPT_SECRET=/d' "$f"
printf '%s\n' 'TITAN_PRIVACY_LEDGER_ENABLED=1' 'TITAN_PRIVACY_LEDGER_PRODUCTS=sorted,supercharged,lms,scheduled,synced,solo' >> "$f"
# Keep an existing secret: a new one makes every earlier receipt fail to verify.
grep -q '^TITAN_PRIVACY_LEDGER_RECEIPT_SECRET=' "$f" || echo "TITAN_PRIVACY_LEDGER_RECEIPT_SECRET=$(openssl rand -hex 32)" >> "$f"
systemctl restart titan-central.service
sleep 3
systemctl --no-pager status titan-central.service
curl --fail http://127.0.0.1:3102/healthz
```

A product that fails 5 times stops retrying. The log then shows `onboarding_stuck_failed` with the onboarding and
company ids; roll that onboarding back (`POST /v1/onboarding/{id}/rollback`) and start again once the cause is fixed.
To check for it: `journalctl -u titan-central.service --since today | grep onboarding_stuck_failed`. To turn
onboarding off, change the line to `TITAN_ONBOARDING_ENABLED=0` and restart.

## Optional [root]: turn on the support console

The support console (`/v1/support/`) lets support staff look up a company and see its apps, entitlements, setup
progress and recent activity, for 10 minutes per grant. Support staff can only look; changes happen on the company
admin page or by the operator. It needs the operator settings and a Logto role for support staff [admin]: in the
operator organisation, create a role (for example "Support"), give it to support staff, and copy its role id.

Then [root], generate the grant key on the server and set both values. Replace `ROLE_ID` with the copied id (several
ids are separated by commas):

```sh
KEY="$(openssl rand -hex 32)"
sed -i "s|^#\? \?TITAN_SUPPORT_ROLE_IDS=.*|TITAN_SUPPORT_ROLE_IDS=ROLE_ID|" /etc/titan-central/central.env
sed -i "s|^#\? \?TITAN_SUPPORT_GRANT_KEY=.*|TITAN_SUPPORT_GRANT_KEY=$KEY|" /etc/titan-central/central.env
unset KEY
grep -q '^TITAN_SUPPORT_ROLE_IDS=' /etc/titan-central/central.env || echo 'missing TITAN_SUPPORT_ROLE_IDS line: add it'
grep -q '^TITAN_SUPPORT_GRANT_KEY=' /etc/titan-central/central.env || echo 'missing TITAN_SUPPORT_GRANT_KEY line: add it'
systemctl restart titan-central.service
sleep 3
systemctl --no-pager status titan-central.service
curl --fail http://127.0.0.1:3102/healthz
```

Optional: set `TITAN_SUPPORT_PRODUCT_PROBES=1` the same way to show each app's live health. Without it, app health
shows as not integrated. Setup progress always comes from Central's own onboarding record and is marked "cached". To
turn the console off, comment out both support lines and restart. Details: [SUPPORT_CONSOLE.md](../docs/SUPPORT_CONSOLE.md).

Without `TITAN_PRIVACY_LEDGER_PROVIDERS` every consent grant is refused. Data requests are posted by an operator
token whose audience is `TITAN_PRIVACY_LEDGER_OPERATOR_AUDIENCE`; leave it unset until you have one.

Smart Tasks (issue #159): apps create, approve and report AI tasks. Only a company owner or admin may approve.
`TITAN_SMART_TASKS_SCOPES` lists the task scopes the Front Desk team gives you; replace `REPLACE_ME` with them.

```sh
f=/etc/titan-central/central.env
sed -i '/^#\? *TITAN_SMART_TASKS_\(ENABLED\|PRODUCTS\|SCOPES\)=/d' "$f"
printf '%s\n' 'TITAN_SMART_TASKS_ENABLED=1' 'TITAN_SMART_TASKS_PRODUCTS=supercharged' 'TITAN_SMART_TASKS_SCOPES=REPLACE_ME' >> "$f"
grep -q '^TITAN_SMART_TASKS_SCOPES=REPLACE_ME$' "$f" && echo 'Set TITAN_SMART_TASKS_SCOPES before restarting'
```

Then restart and check as above. Leave `TITAN_SMART_TASKS_OUTBOX` off until an outbox route lists `smart_task_changed`
(Step 9): an unrouted event holds back that company's later events. To turn either off, set its `_ENABLED` line to `0`
and restart. Rows already written stay.

## Step 9 [root]: hand each app its settings

Each product file in `/etc/titan-central/logto/` belongs to one app: `supercharged.env`, `sorted.env`, `lms.env`,
`scheduled.env`, `synced.env`, `solo.env`. Copy each one to its own app's server over SSH and merge it into that app's
settings, for example:

```sh
scp /etc/titan-central/logto/supercharged.env root@SUPERCHARGED_SERVER:/root/central-login.env
```

Merge the secret lines of `outbox-worker.env` into `/etc/titan-central/outbox-worker.env`, and add one route per
company to `TITAN_OUTBOX_ROUTES` as the comments in that file show, once each app has its inbound endpoint.

Never paste these files into chat, email, tickets or a repository. The per-app steps, including the Front Desk
WordPress plugin, are in [Connect your apps](../docs/CONNECT_YOUR_APPS.md).

## Step 9a [root]: register each app's link signing key

Each app that links accounts makes its own Ed25519 key pair and sends you only its public key (a JWK with `kty`,
`crv` and `x`) and its key id (`kid`), as in [docs/LINKING.md](../docs/LINKING.md), "Operator runbook". Check each one
first: `kty` is `OKP`, `crv` is `Ed25519`, there is no `d`, and the `kid` is new for that app. The app ids are
`sorted`, `supercharged`, `lms`, `scheduled`, `synced` and `solo`; list only the apps that sent a key.

The block below writes the file once with one example entry, opens it so you can replace each `REPLACE_` value (add
one entry per app, `notBefore` is the time you add the key, for example `2026-12-13T00:00:00Z`), checks it with
Central's own startup check as the service user, sets `TITAN_LINK_KEYS_FILE` and restarts. The file holds public keys
only. It goes in `/etc/titan-central-secrets` (mode 0750, group `titan-central`) because the service user cannot read
`/etc/titan-central` (mode 0700).

```sh
APP=/opt/titan-central/current
F=/etc/titan-central-secrets/link-keys.json
install -d -o root -g titan-central -m 0750 /etc/titan-central-secrets
[ -f "$F" ] || ( umask 077; cat > "$F" <<'JSON'
[
  { "productId": "sorted", "keys": [
      { "kid": "REPLACE_KID", "alg": "EdDSA", "jwk": { "kty": "OKP", "crv": "Ed25519", "x": "REPLACE_PUBLIC_X" },
        "notBefore": "REPLACE_TIME" } ] }
]
JSON
)
chown titan-central:titan-central "$F"
chmod 0600 "$F"
nano "$F"
cd "$APP/apps/control-api" && runuser -u titan-central -- env TITAN_LINK_KEYS_FILE="$F" node --input-type=module \
  -e "const m=await import('./src/link-key-config.mjs');try{const s=m.readLinkKeySets(process.env);console.log('link keys OK: '+s.map(p=>p.productId+' '+p.keys.map(k=>k.kid).join(',')).join('; '))}catch(e){console.error(e.message);process.exit(1)}" \
  && { grep -q '^#\? *TITAN_LINK_KEYS_FILE=' /etc/titan-central/central.env || echo '# TITAN_LINK_KEYS_FILE=' >> /etc/titan-central/central.env
       sed -i "s|^#\? *TITAN_LINK_KEYS_FILE=.*|TITAN_LINK_KEYS_FILE=$F|" /etc/titan-central/central.env
       systemctl restart titan-central.service; sleep 3
       systemctl --no-pager status titan-central.service
       curl --fail http://127.0.0.1:3102/healthz; }
cd /
```

If the check prints an error, it names the entry and the rule (never a value); fix the file and run the block again.
Set only one of `TITAN_LINK_KEYS_FILE` and `TITAN_LINK_KEYS_JSON`.

Then, on staging, do one rotation exactly as the runbook in docs/LINKING.md says: add the app's second key with the
first one still in place, restart, let the app switch its signing `kid`, wait at least 5 minutes, set `notAfter` on the
old key, run the block again (it keeps the file and only rechecks, sets and restarts), and confirm that a link signed
with the old key is refused with `key_inactive` while one with the new key works. Record the result in
[#101](https://github.com/Masterleeaus/Central/issues/101).

### Front Desk sites [root] (optional)

WordPress sites connect by site pairing, not by a Logto sign-in. Details:
[FRONT_DESK_PAIRING.md](../docs/integration/FRONT_DESK_PAIRING.md). The nginx location for `/api/tzfd/` must be live
first (separate proxy change).

1. [root] Turn pairing on. The block makes the two files the service reads (owned by the service user, mode 600) and
   opens central.env. In the editor, remove the `#` in front of these lines and set them, then save and close:
   `TITAN_FRONT_DESK_PAIRING_ENABLED=1`, `TITAN_FRONT_DESK_FEATURE_ENDPOINT` (the hosted AI address),
   `TITAN_FRONT_DESK_OPERATIONS=hosted.request`,
   `TITAN_FRONT_DESK_SITE_SECRETS_FILE=/etc/titan-central-secrets/front-desk-site-secrets.json` and
   `TITAN_FRONT_DESK_SITE_URLS_FILE=/etc/titan-central-secrets/front-desk-site-urls.json`.

```sh
install -d -o root -g titan-central -m 0750 /etc/titan-central-secrets
for F in /etc/titan-central-secrets/front-desk-site-secrets.json /etc/titan-central-secrets/front-desk-site-urls.json; do
  [ -s "$F" ] || ( umask 077; echo '{}' > "$F" ); chown titan-central:titan-central "$F"; chmod 0600 "$F"
done
nano /etc/titan-central/central.env
systemctl restart titan-central.service
sleep 3
systemctl --no-pager status titan-central.service
curl --fail http://127.0.0.1:3102/healthz
```

2. [root] For each site: put the site id, its company and its WordPress address in the first line, then run the block.
   It provisions the site (the secret goes into the secrets file and is printed once as two `wp-config.php` lines) and
   prints one pairing code (single use, 15 minutes). Run it in a terminal; it refuses to print a secret into a pipe.

```sh
SITE=REPLACE_SITE_ID COMPANY=REPLACE_COMPANY_UUID SITE_URL=https://REPLACE_WORDPRESS_ADDRESS
cd /opt/titan-central/current
node tools/front-desk-sites/cli.mjs provision --env-file /etc/titan-central/central.env --site "$SITE" --company "$COMPANY" --site-url "$SITE_URL"
node tools/front-desk-sites/cli.mjs mint-code --env-file /etc/titan-central/central.env --company "$COMPANY"
unset SITE COMPANY SITE_URL
```

3. [admin] Give the site owner the two `wp-config.php` lines over a private channel (never chat or email in the clear)
   and the pairing code. They add the lines, then enter the code on the plugin's **AI Services** page and press
   **Connect**.

Later: `rotate` gives a site a new secret (print once, file updated, old secret stops at once), `revoke` disconnects it
for good, and `mint-code` gives a new code. Same command, same options.

## Step 10: turn on PayPal billing

Billing stays off until this step. Do it in the PayPal sandbox first (developer.paypal.com, **Sandbox**), then again with
the **Live** app. Details and every setting are in [SUBSCRIPTIONS.md](../docs/SUBSCRIPTIONS.md#paypal). The plans and
prices are the owner's decision of 2026-12-13 ([plans and prices](../docs/SUBSCRIPTIONS.md#plans-and-prices-owner-decision-2026-12-13)).

1. [admin] In PayPal, create one subscription plan per Central plan id below, at the price shown (A$ a month, GST
   included). Note each PayPal plan id (it starts `P-`) beside its Central plan id. You may leave out plans you are not
   selling yet; only mapped plans can be bought.

   | Central plan id | A$ | Central plan id | A$ |
   |---|---|---|---|
   | `frontdesk_assistant_light` | 19 | `frontdesk_agent_team_light` | 79 |
   | `frontdesk_assistant_standard` | 29 | `frontdesk_agent_team_standard` | 99 |
   | `frontdesk_assistant_heavy` | 39 | `frontdesk_agent_team_heavy` | 129 |
   | `scheduled_byo_keys` | 49 | `sorted_byo_keys` | 49 |
   | `scheduled_standard_ai` | 59 | `sorted_standard_ai` | 59 |
   | `scheduled_unlimited_ai` | 89 | `sorted_unlimited_ai` | 99 |
   | `supercharged_byo_keys` | 99 | `synced_byo_keys` | 49 |
   | `supercharged_standard_ai` | 129 | `synced_standard_ai` | 59 |
   | `supercharged_unlimited_ai` | 179 | `synced_unlimited_ai` | 99 |
   | `solo_byo_keys` | 49 | `skilled_course` | 59 per course |
   | `solo_standard_ai` | 79 | | |
   | `solo_unlimited_ai` | 149 | | |

   Know before you sell: Sorted, Supercharged and Skilled plans grant access in Central. Scheduled, Synced and Solo
   plans grant access (session:open and session:continue, and bookings:read for Scheduled) only for the apps listed in
   `TITAN_BILLING_CANONICAL_GRANTS` in central.env, for example `TITAN_BILLING_CANONICAL_GRANTS=scheduled,synced,solo`.
   Unset, they are recorded and grant nothing. It needs migrations 0039 and 0045 (Step 5); Central refuses to start
   if the database does not allow a listed app. Front Desk plans change the site's plan level only after
   item 6 below; one Front Desk subscription then covers every site of the company. `skilled_course` is per course; how
   a course is sold through PayPal is still open. See SUBSCRIPTIONS.md.

2. [admin] Under **Webhooks**, add `https://titanzero.pro/billing/paypal/webhook` with these events:
   `BILLING.SUBSCRIPTION.ACTIVATED`, `BILLING.SUBSCRIPTION.UPDATED`, `BILLING.SUBSCRIPTION.RE-ACTIVATED`,
   `BILLING.SUBSCRIPTION.SUSPENDED`, `BILLING.SUBSCRIPTION.CANCELLED`, `BILLING.SUBSCRIPTION.EXPIRED`,
   `BILLING.SUBSCRIPTION.PAYMENT.FAILED` and `PAYMENT.SALE.COMPLETED`. Note the webhook id.
3. [admin] Under **Apps & Credentials**, create a REST app (or open the existing one). Note its client id; keep the
   secret page open for the next step. Never paste the secret into chat, email or a ticket.
4. [root] Run this block. It asks for the secret without showing it, stores it in a file only the service user can
   read (mode 600), opens the settings file, then backs up the database, applies migration 0015 if it is not applied
   yet (it asks first), and restarts Central.

In the editor that the block opens, remove the `#` in front of the PayPal lines and set them, then save and close it:

| Setting | Value |
|---|---|
| `TITAN_BILLING_PROVIDER` | `paypal` |
| `TITAN_PAYPAL_WEBHOOK_ID` | The webhook id from 2 |
| `TITAN_PAYPAL_PLAN_MAP` | One entry per PayPal plan from 1: `{"<PayPal plan id>":"<Central plan id>", ...}`, for example `{"P-1AB...":"sorted_standard_ai"}`. The commented line in `deploy/env.example` lists every Central plan id with a `P-REPLACE_...` key; put each real PayPal plan id in its place. A plan id still containing `REPLACE` stops Central on purpose. |
| `TITAN_PAYPAL_CLIENT_ID` | The client id from 3 |
| `TITAN_PAYPAL_CLIENT_SECRET_FILE` | `/etc/titan-central-secrets/paypal-client-secret` |
| `TITAN_PAYPAL_API_BASE` | `https://api-m.sandbox.paypal.com` while testing with the sandbox app; delete the line for live |

```sh
APP=/opt/titan-central/current
install -d -o root -g titan-central -m 0750 /etc/titan-central-secrets
read -r -s -p "PayPal REST app secret (not shown): " PP_SECRET; echo
( umask 077; printf '%s\n' "$PP_SECRET" > /etc/titan-central-secrets/paypal-client-secret )
unset PP_SECRET
chown titan-central:titan-central /etc/titan-central-secrets/paypal-client-secret
chmod 0600 /etc/titan-central-secrets/paypal-client-secret
nano /etc/titan-central/central.env
DB="$(sed -n 's/^TITAN_CENTRAL_DATABASE_URL=//p' /etc/titan-central/central.env)"
pg_dump --format=custom --file="/root/titan-central-$(date +%Y%m%d%H%M).dump" "$DB"
python3 "$APP/tools/migrate.py" --database-url "$DB" --migrations-dir "$APP/migrations" --dry-run
read -r -p "Apply these migrations? Type yes (or no if the list is empty): " OK
[ "$OK" = yes ] && python3 "$APP/tools/migrate.py" --database-url "$DB" --migrations-dir "$APP/migrations"
unset DB OK
systemctl restart titan-central.service
sleep 3
systemctl --no-pager status titan-central.service
curl --fail http://127.0.0.1:3102/healthz
```

If the service does not start, `journalctl -u titan-central.service --since "5 min ago"` names the setting that is
missing or wrong (never its value). To turn billing off again, put the `#` back in front of `TITAN_BILLING_PROVIDER`
and restart.

5. [admin] Test a sandbox purchase. Central starts a checkout only for Front Desk plans (item 7, it sets the
   subscription's `custom_id` to the company id). Other apps have no checkout yet, so their plans cannot be bought until
   each app adds one that sets `custom_id` the same way. After a purchase, check in PayPal's **Webhook events** that each
   delivery got a 200 answer. The webhook simulator's sample events are not signed for your webhook and are answered 401.
6. [root] Optional: let Front Desk plans set the plan level of the company's paired sites. Needs billing on (4) and
   migration 0044, which Step 5 and 4 apply and which creates the database role `titan_front_desk_billing` for you. No
   new secret. The block adds the setting if it is missing, turns it on and restarts Central.

```sh
grep -q '^#\? *TITAN_FRONT_DESK_BILLING_ENABLED=' /etc/titan-central/central.env \
  || echo '# TITAN_FRONT_DESK_BILLING_ENABLED=0' >> /etc/titan-central/central.env
sed -i 's/^#\? *TITAN_FRONT_DESK_BILLING_ENABLED=.*/TITAN_FRONT_DESK_BILLING_ENABLED=1/' /etc/titan-central/central.env
systemctl restart titan-central.service
sleep 3
systemctl --no-pager status titan-central.service
curl --fail http://127.0.0.1:3102/healthz
```

   To turn it off, set `TITAN_FRONT_DESK_BILLING_ENABLED=0` and restart. Levels already written stay until their paid
   end, after which the site reads `free`.
7. [root] Optional: let a paired Front Desk site start a PayPal checkout (`POST /api/tzfd/checkout`,
   [SUBSCRIPTIONS.md](../docs/SUBSCRIPTIONS.md#front-desk-checkout-issue-157)). Needs pairing on (Step 9, Front Desk
   sites), item 6, every Front Desk plan you sell in `TITAN_PAYPAL_PLAN_MAP` once, and each site's WordPress address
   (`--site-url` on provision, or `set-site-url`). The block turns it on and restarts Central. Central only hands back
   PayPal's approve link; the plan changes when PayPal's signed webhook arrives, never on the customer's return.

```sh
grep -q '^#\? *TITAN_FRONT_DESK_CHECKOUT_ENABLED=' /etc/titan-central/central.env \
  || echo '# TITAN_FRONT_DESK_CHECKOUT_ENABLED=0' >> /etc/titan-central/central.env
sed -i 's/^#\? *TITAN_FRONT_DESK_CHECKOUT_ENABLED=.*/TITAN_FRONT_DESK_CHECKOUT_ENABLED=1/' /etc/titan-central/central.env
systemctl restart titan-central.service
sleep 3
systemctl --no-pager status titan-central.service
curl --fail http://127.0.0.1:3102/healthz
```

   To turn it off, set `TITAN_FRONT_DESK_CHECKOUT_ENABLED=0` and restart. Subscriptions already started are unaffected.

## Changing an app secret later (issue #99)

Every sign-in app and service client has a secret that Logto keeps. Change one when a person who had it leaves, when it
may have been seen, or once a year. Logto lets an application hold two secrets at once, so nothing goes offline:

1. [admin] In the Logto console, open **Applications**, then the app (for example `Supercharged service client`), then
   **App secrets**. Add a new secret and set an expiry date, for example one year ahead. Copy it once.
2. [root] On that app's own server, put the new value in its settings (for a service client
   `TITAN_SERVICE_CLIENT_SECRET` or `CENTRAL_SERVICE_CLIENT_SECRET`, for a sign-in app `TITAN_OIDC_CLIENT_SECRET` or
   `CENTRAL_OIDC_CLIENT_SECRET`; for Central's own page `TITAN_CENTRAL_BROWSER_CLIENT_SECRET` in
   `/etc/titan-central/central.env`), then restart that app.
3. [admin] Sign in, or for a service client wait for its next call, and check that it works. Then delete the old secret
   in **App secrets**.

Put the expiry date in your calendar a month ahead, because an app whose only secret has expired stops signing in. A
token issued to one product is refused by every other product's audience check (`urn:titan-central:product:<id>`), so a
leaked service secret reaches one product only; change it anyway.

## If something goes wrong

- Logto entries: the tool never deletes anything. To start an app over, delete it in the Logto console and run
  step 4 again.
- Settings: every merge leaves `/etc/titan-central/central.env.bak-<time>`. Copy it back and restart.
- Code: switch the release symlink back as described in [OPERATIONS.md](OPERATIONS.md#roll-back-an-application-release).
- Database: restore the `pg_dump` file from step 5 with `pg_restore`, after reading the migration's own notes.

The release gates in [#141](https://github.com/Masterleeaus/Central/issues/141) and
[#160](https://github.com/Masterleeaus/Central/issues/160) stay open until step 8 passes on staging.
