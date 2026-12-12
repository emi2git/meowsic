# Meowsic on Cloudflare: what YOU do (setup and go-live)

Everything here needs your own Cloudflare / Google login, so Claude does none of it. Work through it top to bottom.
All commands run in `~/git/apps/meowsic-cf/cloud` (or wherever branch `cloudflare` is checked out).
Nothing is live until step 13. The Mac server and Tailscale keep running until you decide to switch them off.

You need: the Cloudflare account `<your Gmail>` (2-step verification on). **No domain**: production runs on
workers.dev, at **`https://meowsic.<account-subdomain>.workers.dev`** (Worker name `meowsic`; `<account-subdomain>` =
your account's workers.dev subdomain: Workers & Pages → Overview, right side). Below, `<host>` = that host name.
Never write the real subdomain or the Zero Trust team name into a tracked file (the repo is public): they stay in your
local `wrangler.toml` (see the box in step 2) and in the git-ignored `cloud/scripts/scan-public.private`, so the scanner
catches them.

- `wrangler.toml` (top part) already says `workers_dev = true` and `preview_urls = false` (no per-version preview
  hostnames, which would be other names Access does not cover); `PUBLIC_ORIGIN = "https://meowsic.REPLACE_ACCOUNT_SUBDOMAIN.workers.dev"`:
  put your subdomain in. The Worker refuses to run (503) while any `REPLACE_` value is left, and in production answers
  only `PUBLIC_ORIGIN`'s host.
- **No email.** Access requests and new-device alerts are kept in D1 and shown on `/admin` (Requests, Devices, Mail);
  the app shows the admin a badge with the count (`GET /api/admin/badge`). Nothing is mailed (see "Email (optional)"
  at the end if you ever add a domain).
- **No WAF rate limiting**: Cloudflare's WAF rules need a zone (a domain), workers.dev has none. The Worker's own D1
  rate limits are the protection (request access: Turnstile + per-IP / per-email limits; per-user daily write and
  upload caps; alert limits).
- `*.workers.dev` names are **permanent and public** (anyone can see the name); Access keeps everyone else out.

## 1. Tools and login
```sh
cd ~/git/apps/meowsic-cf/cloud
npm install
npx wrangler login          # a browser window opens: Allow
npx wrangler whoami         # note the Account ID
```

## 2. Database (D1) and file storage (R2)
1. Dashboard → **R2 Object Storage** → enable R2 (free tier: 10 GB; Cloudflare asks for a payment method once). Read
   **"Never pay"** below before you go on: R2 is the one part of the account that can charge.
2. Create both:
   ```sh
   npx wrangler d1 create meowsic            # prints database_id
   npx wrangler r2 bucket create meowsic-files --storage-class Standard
   ```
   Do NOT turn on public access, an r2.dev URL or a custom domain for the bucket, add no CORS or lifecycle rules, and
   never make R2 API tokens / S3 keys for it: the files are reached only through the Worker (which meters every call).
3. In `wrangler.toml` (top part, not `[env.dev]`) replace `REPLACE_D1_DATABASE_ID` with that id.
4. Create the tables:
   ```sh
   npx wrangler d1 migrations apply DB --remote
   ```
5. Your own admin row (the migration seeds no one: the repo is public, so no address is in it). Type your Gmail:
   ```sh
   read -r "ME?Your Gmail: "; npx wrangler d1 execute DB --remote --command "INSERT OR IGNORE INTO users(email, role, status, created_at, note) VALUES ('$(printf %s "$ME" | tr 'A-Z' 'a-z')', 'admin', 'active', 0, 'owner')"
   printf %s "$ME" | npx wrangler secret put OWNER_EMAIL; printf %s "$ME" | npx wrangler secret put ADMIN_EMAIL; unset ME
   ```
   The Worker refuses every request (503 "Not set up yet") until `OWNER_EMAIL` and `ADMIN_EMAIL` are set.

> **The repo is public.** Your edits to `wrangler.toml` (database id, team domain, AUD tags, account id, subdomain) stay on
> this Mac: never commit them (`git update-index --skip-worktree cloud/wrangler.toml` keeps git from showing them).
> Emails, tokens and keys go only into `wrangler secret put`. `node cloud/scripts/scan-public.mjs` (also run by
> `npm test`) fails on any of them in a tracked file: run it before every push.
   The R2 bucket stays **private** (no public access, no r2.dev URL): files are served only through the Worker.

## Never pay (read before step 2; check again at go-live)
Hard rule: **Cloudflare must never charge.** The account stays on the **Free plan**. Workers, D1, Access, Turnstile and
Email Routing on the Free plan stop at their limits (they cannot bill). **R2 is the only usage-billed part**: past its
free tier (each month: 10 GB-month Standard storage, 1 M Class A ops = writes / lists, 10 M Class B ops = reads; egress
is free) it charges the card you gave in step 2.1.

**The split** (one account for Meowsic and Emi Xiao Yang, 9 GB in all, 1 GB kept free as a margin):

| | Stored | Class A / month | Class B / month |
|---|---|---|---|
| Meowsic (`cloud/src/meter.js` `CAPS`, `mac/common.py` `R2_CAPS`) | **7 GB** | **400,000** | **4,000,000** |
| Emi Xiao Yang (its own meter, same idea) | **2 GB** | **100,000** | **1,000,000** |
| Both (account) | 9 GB | 500,000 | 5,000,000 |
| R2 free tier | 10 GB | 1,000,000 | 10,000,000 |

(GB = 1000³ bytes, a little under a GiB, so the cap errs on the safe side.) The ops caps are half the free tier, so even
with use the meters can't see (the dashboard, `wrangler r2 object …` by hand) there is room before anything is billed.
What the Worker does: every R2 call goes through one wrapper (`src/meter.js`) that counts it in D1 *before* it runs and
refuses past the caps: a write that would pass 7 GB or the month's Class A cap → **507**, a read past the Class B cap →
**503**, each with a plain message the app shows (the library list keeps working from D1; only pages, scores and audio
wait for the 1st of the next month, UTC). `/admin` shows the meter (stored GB vs cap, ops vs caps, reset date). The daily
cron re-counts the stored bytes from an R2 list. The exporter and the nightly backup print their plan first and refuse
past the caps (the backup then copies the D1 tables only; mac/README.md). The month of the meter is the UTC calendar month; Cloudflare's own billing period may
start on another day (UNCERTAIN): the caps' margin covers that.

**Steps (do them all, they cost nothing):**
1. **Keep Workers on the Free plan.** Never subscribe to **Workers Paid** (Workers & Pages → Plans), never to R2 / D1
   add-ons, Argo, Load Balancing, Images, Stream or any paid zone plan. If the dashboard offers "Upgrade" anywhere, the
   answer is no.
2. **A billing notification at the lowest amount.** Dashboard (account home) → **Notifications** (left menu, or
   Manage Account → Notifications) → **Add** → product **Billing** → **Usage Based Billing** (UNCERTAIN: the exact name may
   differ; pick the one about usage-based billing / billable usage). Choose product **R2**, then make one notification per
   metric with the LOWEST threshold the form accepts (e.g. storage 1 GB over…, or the lowest number offered), delivery:
   your Gmail. If the form asks for a money amount instead, enter the lowest it accepts (e.g. 1 USD). Save, then check
   the "Test" mail arrives if the form offers one.
3. **R2 usage notifications** (same place, Add → **R2** if listed (UNCERTAIN), or again Usage Based Billing → R2):
   - storage above **8 GB** (both apps together, 1 GB under the 9 GB split);
   - Class A operations above **450,000** per month; Class B above **4,500,000** per month.
   These fire before the free tier is reached even if a meter were wrong.
4. **Check the bill page monthly at first**: Manage Account → **Billing** → **Billable Usage** (UNCERTAIN path): it must
   show 0.00. R2 → Overview shows storage and operations for the month.
5. **The bucket stays private**, Standard class. At go-live run (after `wrangler login`; it only reads settings):
   ```sh
   scripts/golive-r2.sh meowsic-files
   ```
   It fails on an r2.dev URL, a custom domain on the bucket, an Infrequent-Access default or lifecycle rule, and runs the
   code check (`scripts/check-r2.mjs`, also part of `npm test`: no presigned / S3 URLs, no r2.dev, no Infrequent
   Access, every Worker entry point metered). Lines marked CHECK: read the answer yourself.
6. **Emi Xiao Yang** uses the same account: give it its own bucket and its own meter with the numbers above
   (2 GB / 100 k / 1 M), never more, so the two together stay at 9 GB / 500 k / 5 M.

## 3. Zero Trust team
1. Dashboard → **Zero Trust** → pick a team name → plan **Free**. Your team domain is `<team>.cloudflareaccess.com`
   (below, `<team>` = that name; add the name to `cloud/scripts/scan-public.private`, never to a tracked file).
2. In `wrangler.toml`: `ACCESS_TEAM_DOMAIN = "<team>.cloudflareaccess.com"` (your real name, local only).

## 4. Google as the login method
1. https://console.cloud.google.com → create a project "Meowsic login" → **APIs & Services → OAuth consent screen**:
   External, app name "Meowsic", your email as support + developer contact → Save. Publish the app ("In production";
   it only asks for name + email, no review needed).
2. **Credentials → Create credentials → OAuth client ID** → Web application:
   - Authorized JavaScript origins: `https://<team>.cloudflareaccess.com`
   - Authorized redirect URIs: `https://<team>.cloudflareaccess.com/cdn-cgi/access/callback`
   → copy Client ID and Client secret.
3. Zero Trust → **Settings → Authentication → Login methods → Add new → Google** → paste both → Save → **Test** (log in once).

## 5. Access applications (who may open what)
Zero Trust → **Access → Applications → Add an application → Self-hosted**, domain = the workers.dev host
`meowsic.<account-subdomain>.workers.dev` (or: Workers & Pages → meowsic → Settings → Domains & Routes → workers.dev →
**Enable Cloudflare Access**, then edit that application). Make these four (the more specific path wins):

| Name | Domain / path | Policy |
|---|---|---|
| Meowsic | `meowsic.<account-subdomain>.workers.dev` (no path) | Name "Family", Action **Allow**, Include → **Emails**: `<your Gmail>` (+ each family member) |
| Meowsic request page | `meowsic.<account-subdomain>.workers.dev` / `request-access` | Action **Bypass**, Include → Everyone (covers `/request-access/` and its files: a static page, no Worker run) |
| Meowsic request API | `meowsic.<account-subdomain>.workers.dev` / `api/request-access` | Action **Bypass**, Include → Everyone |
| Meowsic Mac helper | `meowsic.<account-subdomain>.workers.dev` / `api/mac` | Action **Service Auth**, Include → Service Token `meowsic-mac` (step 6) |

For "Meowsic": Login methods → only **Google**, turn on **Instant Auth**; Session duration 1 week.
Then open the "Meowsic" app → **Overview** → copy the **Application Audience (AUD) Tag** →
`wrangler.toml`: `ACCESS_AUD = "<that tag>"`. Open "Meowsic Mac helper" → Overview → its AUD tag →
`wrangler.toml`: `MAC_ACCESS_AUD = "<that tag>"` (the Worker checks the helper's Access JWT against it).
Preview URLs are off (`preview_urls = false`); if you ever turn them on, Access must cover `*-meowsic.<account-subdomain>.workers.dev` too.

## 6. The Mac helper's keys (service token + bearer tokens)
1. Zero Trust → **Access → Service credentials → Service Tokens → Create**: name `meowsic-mac`, duration non-expiring
   (or 1 year) → copy **Client ID** and **Client Secret** into the Mac Keychain as the helper's setup says
   (mac/SETUP.md), then attach the token to the "Meowsic Mac helper" policy (step 5). Give the Worker the Client ID
   (not the secret): Access puts it in the JWT it signs for the helper (`common_name`), and the Worker accepts
   `/api/mac/*` only with that JWT (a `CF-Access-Client-Id` header alone proves nothing):
   ```sh
   npx wrangler secret put MAC_SERVICE_TOKEN_ID      # paste the Client ID (ends in .access)
   ```
2. Two bearer tokens (jobs + backup). Each command makes a token, keeps it only in the Keychain and gives Cloudflare
   only its SHA-256 (the Keychain names `mac/helper.py` reads: service `meowsic-mac-helper` / `meowsic-mac-backup`, account
   `token`; the service token as `meowsic-cf-access` / `client-id` and `client-secret`, see mac/SETUP.md):
   ```sh
   T=$(openssl rand -hex 32); security add-generic-password -U -s meowsic-mac-helper -a token -T /usr/bin/security -w "$T"; printf %s "$T" | shasum -a 256 | cut -d' ' -f1 | npx wrangler secret put MAC_HELPER_TOKEN_SHA256; unset T
   T=$(openssl rand -hex 32); security add-generic-password -U -s meowsic-mac-backup -a token -T /usr/bin/security -w "$T"; printf %s "$T" | shasum -a 256 | cut -d' ' -f1 | npx wrangler secret put MAC_BACKUP_TOKEN_SHA256; unset T
   ```
   (The first `secret put` may ask to create the Worker: answer yes.)

## 7. Turnstile (the "are you a person" check on Request access)
Dashboard → **Turnstile → Add widget**: name "Meowsic", hostname `meowsic.<account-subdomain>.workers.dev`, mode **Managed** → Create.
- Site key → `wrangler.toml`: `TURNSTILE_SITE_KEY = "<site key>"`, **and** into the static request page's key file
  (git-ignored; the page is served without the Worker, so it can't read `wrangler.toml`):
  ```sh
  printf '{"siteKey":"%s"}\n' '<site key>' > ../web/request-access/key.json
  ```
  Without the file the page still works, but asks the Worker for the key (`GET /api/request-access`): one Worker
  request per page view (see "Known risk: request flooding").
- Secret key → `npx wrangler secret put TURNSTILE_SECRET` (paste it)

## 8. Alerts: on /admin (no email)
Nothing to do. New-device alerts and access requests appear at `https://<host>/admin` (Requests, Devices, Mail), and
the app shows you a badge with how many wait. See "Email (optional)" at the end for mail.

## 9. The signing secret for Approve / Reject links
```sh
openssl rand -base64 48 | tr -d '\n' | npx wrangler secret put APPROVAL_SECRET
```

## 10. The rest of wrangler.toml (top part)
- `REPLACE_ACCOUNT_SUBDOMAIN` in `PUBLIC_ORIGIN` (your workers.dev subdomain)
- `CF_ACCOUNT_ID` = the Account ID from step 1 (used only for the "open the Access policy" link on the approval page)
- `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, `MAC_ACCESS_AUD` (steps 3 and 5), `TURNSTILE_SITE_KEY` (step 7)
- Leave `[env.dev]` as it is.

Check: `grep REPLACE wrangler.toml` prints nothing; `npx wrangler secret list` shows OWNER_EMAIL, ADMIN_EMAIL,
TURNSTILE_SECRET, APPROVAL_SECRET, MAC_HELPER_TOKEN_SHA256, MAC_BACKUP_TOKEN_SHA256, MAC_SERVICE_TOKEN_ID.

## 11. Hardening switches (free; do them all)
- No WAF rate limiting and no zone URL normalisation on workers.dev (both need a domain): the Worker refuses encoded
  path tricks (`%2f`, `/.%2e/`, …) itself, and its D1 rate limits guard `/api/request-access`.
- **Zero Trust → Settings → Authentication**: the Access applications have **Binding cookie** on (the Access cookie
  can't be copied to another browser). A device revoke in `/admin/devices` ends that browser's sign-in (its cookie and
  its Access session; the same browser + IP stays out 30 days), but the person can sign in with Google again elsewhere
  (a new-device alert). **Full lockout = revoke the user in `/admin/users` and remove the email from the Access policy.**
- **Notifications** (Dashboard → Notifications → Add): **Usage-based billing / Workers usage** and **D1 usage** alerts
  to your Gmail, so a spike in requests, D1 rows written or storage is seen before the free limits stop the app. The R2
  and billing notifications are in "Never pay" (above): do those too.
- HTTPS: workers.dev is HTTPS only (TLS settings are per zone; nothing to set without a domain).

## Known risk: request flooding
The open paths (Access **Bypass**) can be called by anyone, and on the Free plan every Worker run counts against the
account-wide **100 000 Worker requests a day** (Meowsic and Emi Xiao Yang together). Past it, the Worker answers
errors until 00:00 UTC: the app is down for the family for the rest of the day. Nothing is charged (Free plan), and
no data is at risk, but it is a cheap denial of service.
- **Mitigated:** the request page is static (`web/request-access/`, `wrangler.toml` `run_worker_first` leaves it out):
  page views, its script, its key file and a missing file below `/request-access/` are answered by Workers Static
  Assets (free and unlimited) without running the Worker; its security headers come from `web/_headers`. Only
  `POST /api/request-access` (the form) runs the Worker, plus `GET /api/request-access` when the key file is missing
  (step 7). Requests to any other path without an Access sign-in are stopped by Access before the Worker.
- **Residual risk:** a script can still POST to `/api/request-access` (or GET it) in a loop. Each call is one Worker
  request, refused cheaply (Turnstile fails → no D1 write), but it still counts toward the 100 k. workers.dev has no
  WAF, so there is nothing in front of the Worker to stop it.
- **Request-access cap trade-off:** after Turnstile, at most 5 new requests per IP per hour and 30 in all per day are
  stored (the D1 write guard). Someone who solves Turnstile 30 times a day (e.g. a paid solver) can use up the 30 and
  block real new requests for that day. A request from an email that is already a user or already waiting is a no-op
  before any counter (no write, same reply), so a repeat never uses up the cap. If it happens: add the person by hand
  in `/admin/users` (and the Access policy).
- **The fix (needs a domain):** move Meowsic to a custom domain on a Cloudflare zone (any cheap domain; the Free zone
  plan is enough), turn on Access for it, and add the free **WAF rate-limiting rule** (Security → WAF → Rate limiting
  rules: path starts with `/api/request-access` or `/request-access`, e.g. 10 requests / 10 s per IP → Block). Then
  turn off `workers_dev`. That stops a flood before the Worker runs.
- **Watch for it:** the **Workers usage** notification (step 11, Notifications) is set, so a spike reaches your Gmail
  before the limit is hit.

## 12. Test before data goes in
```sh
npm test && npm run e2e         # local, synthetic data
npx wrangler deploy --var BUILD_SHA:$(git rev-parse --short HEAD)   # the top-level (production) config only — never --env dev
```
(`BUILD_SHA` is optional: the app shows it and updates on it; without it, open apps still update when the shell
version in `web/sw.js` changes.)
1. Open `https://<host>/` → Google login → the app opens with an empty library ("Connected").
2. Open `https://<host>/admin` → Devices: you and your new device (no email: the alert is under Mail).
3. In a private window (not logged in): `https://<host>/request-access` → send a request with a second Gmail of yours →
   it shows on `/admin` → Requests (the app's badge counts it) → Approve → follow the page's one step (add the email to
   the "Family" policy) → that Gmail can now log in.
4. Admin → Users → Revoke it → it is refused at once. Remove it from the Access policy too.

## 13. Go-live (only when you say so)
0. "Never pay" steps 1–5 done; `scripts/golive-r2.sh meowsic-files` says ok.
1. Import the library with the exporter (`mac/export_to_cloud.py`; it reads a COPY of `~/Documents/Meowsic`, writes D1 + R2).
   The upload prints its plan first (objects, bytes, Class A ops, stored total vs the 7 GB cap) and refuses past a cap;
   give it the meter: `upload … --apply --remote --meter-d1 DB --config wrangler.toml`. Size checked 2026-12-13 (sizes
   only): `items/` 3.2 GB (3.46 × 10⁹ bytes; ~7,100 files, `.history` copies left out), the DB 5 MB (goes to D1, not R2):
   it fits in 7 GB with ~3.5 GB to spare (~7,100 Class A ops).
2. Start the Mac helper (same branch); transcriptions, OMR and Make it sing then run on the Mac again.
3. Use the app at `https://<host>` on iPhone / iPad / Mac (Add to Home Screen again: it is a new origin,
   settings per device start fresh).
4. After some days of use: switch off the old server and Tailscale (CLAUDE.md "Remote access").

## Undo / recovery
- Code: Dashboard → Workers → meowsic → **Deployments** → roll back to an earlier version.
- Data: D1 Time Travel (30 days): `npx wrangler d1 time-travel restore meowsic --timestamp=<ISO time>`.
- Nightly copy of D1 + R2 to the Synology: the Mac helper's backup job (backup token).
- Lock everyone out at once: Zero Trust → Access → Applications → Meowsic → remove the policy's emails (or delete the app
  and the route); or `npx wrangler delete` the Worker.

## Email (optional, off)
Mail needs a domain on Cloudflare with Email Routing (workers.dev can't send). If you add one later: Email Routing →
verify `<your Gmail>` as a destination; in `wrangler.toml` add `[[send_email]]` with `name = "EMAIL"` and set
`MAIL_FROM = "meowsic@<that domain>"`. The Worker then also mails each alert / request to `ADMIN_EMAIL`; `/admin` keeps
showing everything either way.
