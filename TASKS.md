# Meowsic — tasks

The one task list (it used to be ~/Documents/Meowsic/work/pm-tasks.md, which now only points here).
Kept by Claude (PM). Each task is done by a subagent and only marked done once it is tested and live.
Edit it in a worktree and push to v2 like any other change. The user's own requests arrive through in-app
Feedback (Developer → Feedback; scripts/feedback.py). Old phase 1–2 lists: docs/history/.


Updated: 2026-11-25

## In progress
| # | Task | Status |
|---|------|--------|
| 0 | DATA SAFETY: Edit notes never loses edits — drafts in the browser + on the Mac (restore after reload / crash / restart), Save merges onto a score changed meanwhile (else keeps "<title> (my edits)"), no dead-end 409, edit-session lock (423 for other writers), "Saved ✓ hh:mm" / sticky errors (e2e editsafe) | ✅ Pushed, deploying |
| 1 | Edit notes: rest length, Fill next rest, Remove rest, re-spelling (½+⅛ → ⅛+½), incomplete-bar highlight + "Change time for this bar" | ✅ Live (cc127a3) |
| 2 | Edit notes: Lyrics mode (Notes \| Lyrics), paste verse, verses, lyrics-text side panel from chord chart; remove Fit lyrics / Add lyrics from sheet menu | ✅ Live (a5f7384) |
| 3 | Edit notes: Bar ▾ (clear/add LH or RH bar, insert/delete bar), add/remove staff, vocal + piano (3 staves); remove "Make another version" | ✅ Live (584ef94) |
| 14 | Edit notes = one view: every part's notes at once (voice line + both hands, no part switch; multipart.py splits each op by part, one undo step) and words typed in place (click a word / Enter / Aa; Esc back; no Notes \| Lyrics tab) | ✅ Pushed, deploying |
| 12 | Edit notes (Mac mouse + keys): drag a note (pitch in key / ⌥ semitone, sideways onto rests or swap; ghost + name; Esc), click a tie / slur → ✕ or ⌫ removes it, A–G note entry (fill key E→L, whole bar B→W), help text gone → Help page lists the keys | ✅ Pushed, deploying |
| 8 | Pro-editor top 8 (range select, copy/paste, repeat, octave, respell, bar options, repeats/endings, chord symbols + realize) | ✅ Live (54891c1) |
| 12 | Edit notes speed: server keeps each step (no replay of all edits), score stops read without OSMD's cursor repaint, keys queue while an edit is on its way; 70-bar score 1.2–2.2 s → ~0.4 s, 44-bar 0.4–0.7 s → ~0.14 s per edit (e2e editperf) | ✅ Pushed, deploying |
| 11 | Singing voice: default = zh_target (take C, low male) for English, Vietnamese and Mandarin; auto octave fits it; {voice, octave} still override | ✅ Pushed, deploying |
| 10 | Maintainability: project CLAUDE.md, scripts (test-all/smoke/deploy/dev-server), docs tidy, dead-code sweep, /api/health | ✅ Pushed, deploying |
| 4 | Add music → Chords: fit iPad Pro/iPhone, auto-tags + "+ Tag", never save empty chords, refill One Day More | ✅ Live (a6de135) |
| 4b | Singing: only sing lyric notes, wrong-note diagnosis, Approve/Reject toggles, Mandarin + voice choice, sing 两只老虎 (m-nrogmyq) | ✅ Live (takes page re-rendered; verdicts via scripts/verdicts.py) |
| 5 | Manage library on iPad: fix layout, no suggested starts, no hint text, Help button, search-only picker, no "Show hidden", ✓ icon, small Undo, declutter | ✅ Pushed 290e665, deploying |
| 6 | flows.mjs 1 failing check after the Manage library merge | ✅ Test-setup bug, fixed (0b3f98b) |
| 7 | Sidebar: Developer → Feedback; sections Manage (Library, Tags, App) + Developer (Stats, Activities, Feedback, Keyboard); no Beta | ✅ Live (e1ca1d3) |
| 13 | Old UI in Meowsic.app (stale shell): page updates itself (health vs built-in shell+sha on start / back in view → SW update → one reload, loop guard, pill while Edit notes is open); sw.js deletes old caches, page loads network-first (4 s) then saved shell; App + Help show running sha + shell (e2e swupdate, shell v43) | ✅ Pushed, deploying |
| 15 | Failed jobs log (Developer → Failed jobs, #/failed; `failures.py`, table `failure`, never pruned): every failed score job / create request from any source with stage, error, traceback, Retry; backfilled from the job table + server.log. Facebook links tried without a login first, Keychain-guarded (the 2 reels on 2026-11-29 hung on the Keychain dialog). GET /check → 200 {none} (no more 404s), shell v67 (pytest test_failures, test_ytdlp_login; e2e failedjobs) | ✅ Pushed, deploys at 02:00 |
| 16 | Cloudflare move, branch `cloudflare` (not live): Worker + D1 + R2 (`cloud/`), browser score engine (M-PY, merged), Mac side (`mac/`: job helper, exporter onto cloud/migrations, D1 + R2 backup, merged 2026-12-12). Lyrics jobs Mac only (501 in the cloud). Public-repo scrub: owner email = wrangler secret, no seed row, `cloud/scripts/scan-public.mjs` in `npm test`. Tests: `cd cloud && npm test && npm run e2e && npm run e2e:full`, `mac/test` | 🔧 Built + tested locally (full e2e: export → local D1/R2 → app → helper jobs → backup/restore); not deployed (cloud/SETUP.md, mac/SETUP.md). Security review F1–F12 fixed with regression tests (cloud/test/secrev.test.js, mac/tests) |
| 16a | Cloud load speed: shell cache-first in sw.js (all app files precached, v75), modulepreload for all 69 modules (`scripts/web-shell.mjs` + drift tests), year-long private Cache-Control for vendor/ + icons in the Worker. Warm launch at +150 ms/request: 2.6 s / 81 requests → 0.36 s / 5 | ✅ On `cloudflare` (not deployed) |

## Next (queued)
| # | Task |
|---|------|
| 8 | Pro-editor features: range select, copy/cut/paste, repeat (R), octave ±, ♯/♭ respell, pickup + key/time change, repeat signs + 1st/2nd endings, chord symbol edit + realize to LH. Starts after 1–3 merge. |
| 9 | Runners-up: add interval (chord), playback follow-scroll, per-staff mute/solo |

## Waiting on you (tests on the device)
- iPad Play after the app has been in the background
- iPad mic
- Re-add Home Screen icon (white top band)
- Keyboard beta + Edit notes 🎹 on the Mac with the Yamaha (Calibrate first)
- Approve voices: https://192.168.1.50:5180/takes/

## Future (agreed, not started)
| # | Task |
|---|------|
| F1 | Move production to the MacBook Pro server (ssh_server, 24/7, LaunchDaemon, single writer, backups to Synology); MacBook Air = dev only. Plan agreed 2026-11-25; the user starts it later. See [docs/server-plan.md](docs/server-plan.md) |

## Parked
- Record your own singing/talking voice (future beta, in Feedback)

## Done today (live)
- Daily jobs (launchd): 14:00 scripts/daily-fix (headless Claude, auto mode: feedback + failed jobs → fix, test, push; no deploy) and 02:00 scripts/daily-deploy (deploy + test-smoke, retries until 05:00); reports in ~/Documents/Meowsic/daily-fix/
- Daily jobs fixed (2026-12-05): no ~/Documents from launchd (TCC): quiet check / backup / restart over HTTPS (/api/deploy/*, server re-execs itself), lock + CA copy in ~/Library/Application Support/Meowsic, reports in ~/Library/Logs/Meowsic/daily-fix; branch daily-fix-<stamp>; git fetch retries (DNS); dry-run switch file for kickstart tests
- Agent handbook: docs/agent-handbook.md (process, hard rules, editnotes ops, known bugs, where to look), required reading from CLAUDE.md
- Remote access via Tailscale: https://meowsic-mac.tailf62bf.ts.net (tailnet only, `tailscale serve` → :5180, Funnel off; rootless LaunchAgent com.emi.tailscaled; CLAUDE.md "Remote access (Tailscale)")
- Edit notes: 32nd notes and rests (button, key 1, dotted, MIDI key B, A–G after a length key, paste; divisions raised safely) and every length shown as a note / rest glyph instead of 1/16-style text, also in Help and the Keyboard beta (pytest test_note32, e2e note32)
- Hands: L · Both · R beside Play (score view + Edit notes); 3+ staves = a toggle per staff (V R L); plays only the chosen staves, at once while playing; chords follow the left hand; remembered per device (e2e hands)
- Edit notes: drag the orange play line by its grip (touch + mouse), snaps to notes, across lines; hold at the page edge turns the page; dropping sets Play / ▶ From here start; dragging while playing seeks (e2e cuedrag)
- Play chords: score toolbar toggle plays the chord names above the bars as piano chords with the score (repeats, from here, tempo, stop; remembered per device)
- Add score: only running/queued jobs, compact, below the form; done/failed live in Activities
- Singing: Vietnamese lyrics keep every letter (Unicode, NFC; the A-Z reader cut most syllables) and each syllable is read as ARPAbet for SoulX-Singer (it has no Vietnamese phonemes)
- OMR: keep all lyrics; chords from sheet fixed (all 5 benchmark songs 100%); scores remade, old copies in Trash
- One Day More + Home NDP lyrics fitted; Home NDP lyric-loss bug (Revert) fixed + recovered
- Verified badge (icon) + library ✓; Tags moved; Key column; library auto-fill on add
- Complete info tab (+ glitch fixes); Manage library redesign (hub, review, Fix pages, crop, trash)
- Menus cleaned (Info / tools / Export / Trash); Request singing voice; Books read-only; complete-song bug
- Quick feedback button; mic fix; white top band fix; swipe-close only in view mode
- Chord strip on top; kids note-name stems; no tempo marks; score zoom per device
- Play button iOS fixes (stuck audio after background)
- Edit notes: both hands, beams/rest tidy, play from here, auto-cue, pages, ties/slurs kept, MIDI keyboard input
- Keyboard beta (Connect + Fix notes by playing, length keys, accurate hold-to-length)
- 22 voices × 4 songs on the takes page
- Left menu regrouped; Help moved to Settings
- Score ⋯: Edit notes removed (it is the toolbar ✎, on screen at every width); menus/editnotes tests updated
- Score tempo control (− BPM +, steps of 5, hold repeats, tap to type / Tap / ↺ score tempo; 30–240; per score on the entry's rate; live change without restart; Edit notes and Voice follow it, the voice time-stretched with pitch kept); tests/e2e/tempo.mjs
- Edit notes: Even out (= button / key Q): 2+ notes or rests one after the other in one voice and bar get one length each, same total (dotted 8th + 16th or Scotch snap → two 8ths; quarter + 8th → two dotted 8ths); pitches, ties, slurs, lyrics kept; triplet-only splits refused (pytest test_evenout, e2e evenout)
- Auto-tag loop fixed: a finished tags job's {suggestions} result was fed back as new item ids (store.js refreshJobs) → 'type dict is not supported' failures; now only string ids from list results, and /api/ai/autotag refuses non-string ids (400). Shell v68 (daily-fix 2026-12-05)
