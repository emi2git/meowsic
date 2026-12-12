# Meowsic on Cloudflare: what YOU do (setup and go-live)

Everything here needs your own Cloudflare / Google login, so Claude does none of it. Work through it top to bottom.
All commands run in `~/git/apps/meowsic-cf/cloud` (or wherever branch `cloudflare` is checked out).
Nothing is live until step 13. The Mac server and Tailscale keep running until you decide to switch them off.

You need: the Cloudflare account `<your Gmail>` (2-step verification on), and **a domain on Cloudflare**
(Email Routing and the Access login need one; any cheap domain from Cloudflare Registrar works). Below,
`meowsic.example.com` = the host name you pick for the app, `example.com` = that domain.

**No domain yet?** It still works, without email: every alert and access request is kept in D1 and shown at
`/admin/mail` (Approve / Reject links included). Then in `wrangler.toml` (top part) delete the `[[send_email]]` block
and the `routes = [...]` lines, set `MAIL_FROM = ""` and `workers_dev = true`, and use `https://meowsic.<your-subdomain>.workers.dev` as the
host everywhere below (for Access: Workers → meowsic → Settings → Domains & Routes → workers.dev → enable
**Cloudflare Access**, then edit that Access application's policy as in step 5). Skip step 8. Add a domain later for
email alerts. (`send_email` can only send from a domain whose Email Routing is on in your account; pages.dev /
workers.dev can't.)

**The host name is not chosen yet**: it is only config (`REPLACE_HOSTNAME` in `routes` and `PUBLIC_ORIGIN`); the
Worker refuses to run (503) while any `REPLACE_` value is left, and in production answers only that host. Note that
`*.workers.dev` / `*.pages.dev` names are **permanent and public** (anyone can see the name; it cannot be renamed
later), so pick one that does not say whose library it is; Access still keeps everyone else out.

## 1. Tools and login
```sh
cd ~/git/apps/meowsic-cf/cloud
npm install
npx wrangler login          # a browser window opens: Allow
npx wrangler whoami         # note the Account ID
```

## 2. Database (D1) and file storage (R2)
1. Dashboard → **R2 Object Storage** → enable R2 (free tier: 10 GB; Cloudflare asks for a payment method once).
2. Create both:
   ```sh
   npx wrangler d1 create meowsic            # prints database_id
   npx wrangler r2 bucket create meowsic-files
   ```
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

> **The repo is public.** Your edits to `wrangler.toml` (database id, team domain, AUD tag, account id, host) stay on
> this Mac: never commit them (`git update-index --skip-worktree cloud/wrangler.toml` keeps git from showing them).
> Emails, tokens and keys go only into `wrangler secret put`. `node cloud/scripts/scan-public.mjs` (also run by
> `npm test`) fails on any of them in a tracked file: run it before every push.
   The R2 bucket stays **private** (no public access, no r2.dev URL): files are served only through the Worker.

## 3. Zero Trust team
1. Dashboard → **Zero Trust** → pick a team name, e.g. `<team>` → plan **Free**.
   Your team domain is `<team>.cloudflareaccess.com`.
2. In `wrangler.toml`: `ACCESS_TEAM_DOMAIN = "<team>.cloudflareaccess.com"`.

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
Zero Trust → **Access → Applications → Add an application → Self-hosted**. Make these four (the more specific path wins):

| Name | Domain / path | Policy |
|---|---|---|
| Meowsic | `meowsic.example.com` (no path) | Name "Family", Action **Allow**, Include → **Emails**: `<your Gmail>` (+ each family member) |
| Meowsic request page | `meowsic.example.com` / `request-access` | Action **Bypass**, Include → Everyone |
| Meowsic request API | `meowsic.example.com` / `api/request-access` | Action **Bypass**, Include → Everyone |
| Meowsic Mac helper | `meowsic.example.com` / `api/mac` | Action **Service Auth**, Include → Service Token `meowsic-mac` (step 6) |

For "Meowsic": Login methods → only **Google**, turn on **Instant Auth**; Session duration 1 week.
Then open the "Meowsic" app → **Overview** → copy the **Application Audience (AUD) Tag** →
`wrangler.toml`: `ACCESS_AUD = "<that tag>"`.

## 6. The Mac helper's keys (service token + bearer tokens)
1. Zero Trust → **Access → Service credentials → Service Tokens → Create**: name `meowsic-mac`, duration non-expiring
   (or 1 year) → copy **Client ID** and **Client Secret** into the Mac Keychain as the helper's setup says
   (branch `cloudflare-mac`), then attach the token to the "Meowsic Mac helper" policy (step 5).
2. Two bearer tokens (jobs + backup). Each command makes a token, keeps it only in the Keychain and gives Cloudflare
   only its SHA-256 (the Keychain names `mac/helper.py` reads: service `meowsic-mac-helper` / `meowsic-mac-backup`, account
   `token`; the service token as `meowsic-cf-access` / `client-id` and `client-secret`, see mac/SETUP.md):
   ```sh
   T=$(openssl rand -hex 32); security add-generic-password -U -s meowsic-mac-helper -a token -T /usr/bin/security -w "$T"; printf %s "$T" | shasum -a 256 | cut -d' ' -f1 | npx wrangler secret put MAC_HELPER_TOKEN_SHA256; unset T
   T=$(openssl rand -hex 32); security add-generic-password -U -s meowsic-mac-backup -a token -T /usr/bin/security -w "$T"; printf %s "$T" | shasum -a 256 | cut -d' ' -f1 | npx wrangler secret put MAC_BACKUP_TOKEN_SHA256; unset T
   ```
   (The first `secret put` may ask to create the Worker: answer yes.)

## 7. Turnstile (the "are you a person" check on Request access)
Dashboard → **Turnstile → Add widget**: name "Meowsic", hostname `meowsic.example.com`, mode **Managed** → Create.
- Site key → `wrangler.toml`: `TURNSTILE_SITE_KEY = "<site key>"`
- Secret key → `npx wrangler secret put TURNSTILE_SECRET` (paste it)

## 8. Email to you (alerts and access requests)
1. Dashboard → `example.com` → **Email → Email Routing → Get started / Enable** → let it add its DNS records (MX + TXT).
2. **Destination addresses → Add** `<your Gmail>` → open the verification mail in Gmail → Verify.
3. `wrangler.toml`: `MAIL_FROM = "meowsic@example.com"` (any name at that domain; nothing else to create).
   The Worker only ever mails `ADMIN_EMAIL` (step 2.5), and Email Routing delivers only to verified addresses.

## 9. The signing secret for Approve / Reject links
```sh
openssl rand -base64 48 | tr -d '\n' | npx wrangler secret put APPROVAL_SECRET
```

## 10. The rest of wrangler.toml (top part)
- `REPLACE_HOSTNAME` (twice: `routes` and `PUBLIC_ORIGIN = "https://meowsic.example.com"`)
- `CF_ACCOUNT_ID` = the Account ID from step 1 (used only for the "open the Access policy" link on the approval page)
- Leave `[env.dev]` as it is.

Check: `grep REPLACE wrangler.toml` prints nothing; `npx wrangler secret list` shows TURNSTILE_SECRET, APPROVAL_SECRET,
MAC_HELPER_TOKEN_SHA256, MAC_BACKUP_TOKEN_SHA256.

## 11. Hardening switches (free; do them all)
- **Security → WAF → Rate limiting rules → Create** (the free plan has one rule): if URI Path equals
  `/api/request-access`, **5 requests per 1 minute per IP → Block 10 minutes**. The open page is the one thing a
  stranger can reach; this keeps a flood away from the Worker and D1.
- **Rules → Settings → Normalize incoming URLs**: on, and **Normalize URLs to origin**: on (paths like
  `/request-access/.%2e/api/…` are cleaned before Access matches its paths; the Worker also refuses them).
- **Zero Trust → Settings → Authentication**: the Access applications have **Binding cookie** on (the Access cookie
  can't be copied to another browser). A device revoke in `/admin/devices` only signs out one browser; to lock a
  person out, revoke the user in `/admin/users` and remove the email from the Access policy.
- **Notifications** (Dashboard → Notifications → Add): **Usage-based billing / Workers usage** and **D1 usage** alerts
  to your Gmail, so a spike in requests, D1 rows written or storage is seen before the free limits stop the app.
- **SSL/TLS → Edge Certificates**: Always Use HTTPS on, minimum TLS 1.2.

## 12. Test before data goes in
```sh
npm test && npm run e2e         # local, synthetic data
npx wrangler deploy             # the top-level (production) config only — never --env dev
```
1. Open `https://meowsic.example.com/` → Google login → the app opens with an empty library ("Connected").
2. An email "new device for `<your Gmail>`" arrives. Open `https://meowsic.example.com/admin`: you and the device.
3. In a private window (not logged in): `https://meowsic.example.com/request-access` → send a request with a second
   Gmail of yours → the request email arrives → Approve → follow the page's one step (add the email to the "Family"
   policy) → that Gmail can now log in.
4. Admin → Users → Revoke it → it is refused at once. Remove it from the Access policy too.

## 13. Go-live (only when you say so)
1. Import the library with the exporter from branch `cloudflare-mac` (it reads `~/Documents/Meowsic`, writes D1 + R2).
2. Start the Mac helper (same branch); transcriptions, OMR and Make it sing then run on the Mac again.
3. Use the app at `https://meowsic.example.com` on iPhone / iPad / Mac (Add to Home Screen again: it is a new origin,
   settings per device start fresh).
4. After some days of use: switch off the old server and Tailscale (CLAUDE.md "Remote access").

## Undo / recovery
- Code: Dashboard → Workers → meowsic → **Deployments** → roll back to an earlier version.
- Data: D1 Time Travel (30 days): `npx wrangler d1 time-travel restore meowsic --timestamp=<ISO time>`.
- Nightly copy of D1 + R2 to the Synology: the Mac helper's backup job (backup token).
- Lock everyone out at once: Zero Trust → Access → Applications → Meowsic → remove the policy's emails (or delete the app
  and the route); or `npx wrangler delete` the Worker.
