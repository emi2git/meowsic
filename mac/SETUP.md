# mac/ setup: the user's steps (at the Cloudflare cutover, not before)

Nothing here is installed yet. Do these steps after M-CF's Worker is deployed and this branch is merged into the live
checkout (`~/git/apps/meowsic`). Paths below assume that checkout.

## 1. Keychain items (once)
Each command asks for the value twice (typed or pasted; it never lands in the shell history). `-T /usr/bin/security`
lets the helper read it without a dialog. `-U` updates an item that is already there.

```sh
security add-generic-password -U -s meowsic-mac-helper -a token         -T /usr/bin/security -w   # helper token (scope jobs)
security add-generic-password -U -s meowsic-mac-backup -a token         -T /usr/bin/security -w   # backup token (scope backup)
security add-generic-password -U -s meowsic-cf-access  -a client-id     -T /usr/bin/security -w   # Access service token: Client ID
security add-generic-password -U -s meowsic-cf-access  -a client-secret -T /usr/bin/security -w   # Access service token: Client Secret
```
- Make a token: `openssl rand -hex 32`. The Worker keeps only its SHA-256 (wrangler secret `MAC_HELPER_TOKEN_SHA256`,
  and the backup one M-CF names): `printf %s '<token>' | shasum -a 256`.
- The Access service token comes from Cloudflare Zero Trust → Access → Service Auth (policy "Service Auth" on `/api/mac/*`).
- Check (shows the item, not the secret): `security find-generic-password -s meowsic-mac-helper -a token`.
- Remove: `security delete-generic-password -s meowsic-mac-helper -a token` (same for the others).

## 2. Settings file (no secrets)
`~/Library/Application Support/Meowsic/mac-cloud.json`:
```json
{
  "baseUrl": "https://<the Worker's host>",
  "backupDir": "/Users/<you>/Library/CloudStorage/SynologyDrive-SynologySync/Meowsic Backup",
  "kinds": ["transcribe", "omr", "sing", "version"],
  "linkHosts": ["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be", "youtube-nocookie.com",
                "www.youtube-nocookie.com", "facebook.com", "www.facebook.com", "m.facebook.com", "web.facebook.com",
                "fb.watch", "www.fb.watch", "fb.com", "www.fb.com"]
}
```
Only `baseUrl` and `backupDir` are needed; the rest shows the defaults. `linkHosts` are exact host names (no
"any subdomain"); redirect endpoints (`/redirect`, `l.php` …) are always refused. The Synology folder suggested is a new
`Meowsic Backup` folder in `SynologyDrive-SynologySync` (`SynologyDrive-SynologyFamily` also exists; pick one):
`mkdir -p ~/Library/CloudStorage/SynologyDrive-SynologySync/Meowsic\ Backup`.

## 3. Try by hand
```sh
cd ~/git/apps/meowsic
server/.venv/bin/python mac/helper.py --check        # settings + Keychain items: prints ok
server/.venv/bin/python mac/helper.py --once         # claims one job if one waits, runs it, exits
server/.venv/bin/python mac/backup_cloud.py backup   # first full backup into backupDir
server/.venv/bin/python mac/backup_cloud.py verify
```
Logs: `~/Library/Logs/Meowsic/helper.log`, `~/Library/Logs/Meowsic/backup.log`.

## 4. launchd (helper always on; backup 03:30 nightly)
```sh
cd ~/git/apps/meowsic
for p in com.emi.meowsic-mac-helper com.emi.meowsic-cloud-backup; do sed "s|__HOME__|$HOME|g" mac/launchd/$p.plist > ~/Library/LaunchAgents/$p.plist; done   # the templates say __HOME__
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.emi.meowsic-mac-helper.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.emi.meowsic-cloud-backup.plist
launchctl kickstart gui/$(id -u)/com.emi.meowsic-cloud-backup     # one backup now, to see it work from launchd
launchctl print gui/$(id -u)/com.emi.meowsic-mac-helper | grep -E 'state|last exit'
```
- If macOS asks whether python may use the Synology Drive folder, allow it. If `backup.launchd.log` says
  "Operation not permitted", give `server/.venv/bin/python`'s real binary (`readlink -f`) access to the folder in
  System Settings → Privacy & Security (Files and Folders, else Full Disk Access).
- Pause the helper (no new jobs): `touch ~/Library/Application\ Support/Meowsic/mac-helper.paused` (delete it to go on).
- Off: `launchctl bootout gui/$(id -u)/com.emi.meowsic-mac-helper` (and `…/com.emi.meowsic-cloud-backup`).

## 5. Migration at cutover (the user runs it; never on the live folder itself)
```sh
W=$(mktemp -d -t meowsic-migrate); echo "$W"              # a fresh, empty folder for the copy and the export
cp -c -R ~/Documents/Meowsic "$W/copy"                    # quit / stop using the app first; APFS clone, instant
cd ~/git/apps/meowsic
server/.venv/bin/python mac/export_to_cloud.py export --data "$W/copy" --out "$W/export"
                                                         # (onto cloud/migrations) must print "verify": {"ok": true, …}; read report.json notes / oversize
cd cloud && for f in "$W"/export/d1/data-*.sql; do npx wrangler d1 execute <db name> --remote --file "$f" || break; done; cd ..
server/.venv/bin/python mac/export_to_cloud.py upload --out "$W/export" --bucket <bucket>                    # dry run: the plan + commands
server/.venv/bin/python mac/export_to_cloud.py upload --out "$W/export" --bucket <bucket> --apply --remote --meter-d1 <db name> --config cloud/wrangler.toml
rm -rf "$W"                                               # after checking the app in the cloud
```
If a file fails, fix the cause and rerun the whole loop; it is safe (data-000.sql first empties only the tables the
export fills, never users / r2_* / d1_migrations, so every run ends in the same rows). A rerun of the upload overwrites
the same keys; it counts the bytes again in the R2 meter until the daily reconcile corrects it (over, never under).
`--out` must be a new or empty folder (the exporter refuses anything else).

## 6. Restore drill (local only)
```sh
server/.venv/bin/python mac/backup_cloud.py restore --sqlite /tmp/meowsic-restore.db          # newest dump → a new SQLite
server/.venv/bin/python mac/backup_cloud.py restore --d1-local <db name> --config cloud/wrangler.toml --persist-to /tmp/d1-restore
```
A restore into the real D1 is a manual decision: `restore` writes the SQL into a temp folder and runs it locally only;
for the real one, use D1 Time Travel first (`wrangler d1 time-travel restore`), else `wrangler d1 execute --remote --file`
on the SQL that `backup_cloud.restore_sql` makes. R2 files are plain files under `<backupDir>/r2/objects/<key>`.
