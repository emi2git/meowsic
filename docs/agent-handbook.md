# Agent handbook (required reading)

What the coordinating (PM) session knows, for every agent: worktree workers, the deploy agent and the daily 2 pm fix run.
`CLAUDE.md` holds the detail. This page is the short list plus the things learned the hard way. Links point to the detail instead of repeating it.

## 1. Process
| Step | What |
|---|---|
| Daily fix run (2 pm, headless) | Prompt: `scripts/daily-fix.prompt.md`. Read open feedback (`scripts/feedback.py list`, then `set <id> <status> --note`) and the failed-jobs log (§8), fix, test, and push to v2. It never deploys. |
| Deploy | Once a day at 02:00: `scripts/daily-deploy` (launchd `com.emi.meowsic-daily-deploy`) runs `MEOWSIC_SELF_IPS=100.74.199.55 scripts/deploy` when origin/v2 is ahead of live, then `scripts/test-smoke`; a quiet-check refusal retries every 15 min until 05:00. The 2 pm fix run is launchd `com.emi.meowsic-daily-fix` (`scripts/daily-fix`). Plists: `~/Library/LaunchAgents/com.emi.meowsic-daily-{fix,deploy}.plist` (copies in `scripts/launchd/`). Reports: `~/Library/Logs/Meowsic/daily-fix/YYYY-MM-DD.md` (linked from `~/Documents/Meowsic/daily-fix`); logs `~/Library/Logs/meowsic-daily-{fix,deploy}.log`. launchd jobs can't read `~/Documents` (macOS privacy): the deploy asks the server over HTTPS (`/api/deploy/quiet|backup|restart`, `livestate.py`), lock + CA copy live in `~/Library/Application Support/Meowsic`. Ad-hoc deploys happen only when the user says "deploy now". Details: CLAUDE.md "How to deploy". |
| Worker loop | Work in a git worktree, never in `~/git/apps/meowsic`. Commit, `git merge origin/v2`, run `scripts/test-all` (docs-only changes may skip it), then `git push origin HEAD:v2`. |
| Worktree setup | Symlink `server/.venv`, `omr/.venv`, **`transcribe/.venv`** and `tests/e2e/node_modules` from the live checkout (CLAUDE.md "How to run"). |
| Web change | Run `node scripts/web-shell.mjs` (the modulepreload list in `index.html`, `SHELL_FILES` + `BUILD` in `sw.js`; `cloud` `npm test` and `server/tests/test_webshell.py` fail until then) and bump `SHELL` in `web/sw.js` (`meowsic-shell-vNN`; after a merge take the next free number, because another branch may have used yours, and rerun the script). The app shell is cache-first: without a new sw.js the devices keep the old files. |
| Every task | Add or update a line in `TASKS.md`. |
| Commit trailer | The two lines below, as the last lines of the message. Never put song titles or lyrics in a commit. |

```
Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01XLPqyxxvo7iQ8jw5bisDSe
```

## 2. Hard rules
- **Never write to an item that has an active edit session.** Check both `GET /api/items/{id}/editsession` → `active:false` and that `~/Documents/Meowsic/work/server.log` shows no editnotes, preview, draft or lyrics request on that id in the last 10 min. A clash once lost the user 30 min of work. Other writers get 423: wait, never work around it.
- **Never kill, signal, restart or debugger-attach (lldb / py-spy) the live server.** An lldb attach once killed it. Only `scripts/deploy` restarts it. Its quiet check (`scripts/deploy_quiet.py`) fails closed (exit 2).
- Tests never touch `:5180` or `~/Documents/Meowsic` (`tests/e2e/live-guard.mjs`, `scripts/meowsic_dev.py` enforce it).
- No temp files in the live checkout or in the repo. Use the scratchpad and delete it afterwards.
- **Logged routes only**, so each change gets an Activities row with a 24 h Undo:
  - `POST /api/items/{id}/editnotes {sha, ops, mode:'this'|'new'}` (preview first);
  - the `…/lyrics` route;
  - `PATCH /api/items/{id}`;
  - for a new version, `POST /api/items {fromItemId, musicxmlText, version}`.
  - Avoid `PUT …/musicxml` (it writes no Activities row).
- **Verified tag = the user's.** Never add it unasked. It is never copied to a new version (`db.NEVER_COPIED_TAGS`, `carried_tags`). Known gap: split sheet (`pages.py`) and book split (`booksplit.py`) still copy `it['tags']` as-is.
- **`m-irrw2nj` (Our Singapore) is hands off.** It is the user's finished score. Skip it in every bulk pass.
- **Publisher content stays on this Mac**: scans, lyrics and even song names. It never goes into git, external services or commits. Never print lyrics; give counts only.
- No package, model or media downloads without the user's OK (exception: a video the user linked as a source may be downloaded, then deleted). Models go only in `~/ai/models`.
- Never enter credentials, never enable Tailscale Funnel, and never use `sudo`.

## 3. Transcription standard
Full procedure: `.claude/skills/transcribe-sheet/SKILL.md` (+ `verify.md`, `saving.md`, `lessons.md`) and `docs/score-playbook.md`.
- Use the piano sheet if one exists, else a lead sheet only (melody + chords + words; never add our own accompaniment). Copy the sheet exactly, including the lyrics.
- No pedal marks (`unpedal`). Every score has chord symbols over the whole piece.
- Use 5 independent verifiers (visual, OMR diff, text, markings, blind), then 1 fixer. Each compares (onset, duration, pitch) per note with `~/git/scripts/score-onsets.py` (not moved into the repo) and confirms every note→rest boundary.
- Credits are written by the server (`db.score_byline`): "Transcribed by Meowsic", and "Arranged by Meowsic" for a version made from a score.
- Version names: `original, vocal, lead, duet, accomp, clear, pro, easy` (`db.SCORE_VERSIONS`). A piano score is `original`; `piano` is refused.

## 4. Editnotes ops (quick catalogue)
Bars are **0-based** and staves 1-based. The full shapes are in the docstrings of `staffmove.edit()` and the `*ops.py` modules, with a table in `saving.md`.
| Op | Module / note |
|---|---|
| `chord {bar, on, text, part?}` | `chordops.py`. Goes into the part that already holds chord names, else the top part (the melody, not the piano). `on` is in quarters from 0. |
| `movechords {from, to}` | Repair for chords written into the wrong part. |
| `realize` | Chord names → left hand. |
| `unpedal {staff?}` | `pedalops.py` |
| `lyrics {staff, verse, notes}` | `lyricsedit.set_lyrics` |
| `delstaff`, `delbar`, `insbar`, `addstaff`, `clearbar`, `addhand` | `barops.py` |
| `tempo`, `rescale` | `rescaleops.py`. `rescale` halves or doubles the note values of a stretch. |
| `shift` | `dragops.py` (a note dragged to another beat) |
| `unslur {refs, at:'start'}` | `at:'start'` removes only the slurs that start on the note. |
| `pickup`, `keysig`, `timesig`, `repeat`, `ending`, `clef` / `ottava` / `even` / `clear`, `paste`, `respell` | `structops`, `octaveops`, `evenops`, `rangeops` |
| Several parts | `multipart.py` splits an op by part (global refs), still one undo step. |

## 5. Known recurring bugs and their fixes
| Bug | Fix / status |
|---|---|
| YouTube / audio scores: LH note + rest at bar ends | `transcribe/pipeline/score.py`: legato hold until the next onset, `rest_min` 1 quarter, ring check (`ring_probe`), pedal CC64 holds notes, `split_hands`. `rhythm.py` guards against tempo ×2 / ×0.5 jumps. Playbook §4. |
| Score ending at the wrong scale (note values doubled or halved) | The `rescale` op. |
| A chord op wrote into the piano part | Fixed (7665d37): it goes into the part holding chords / the top part. `movechords` repairs old scores. |
| Auto-reload interrupted edits | Unsaved work holds the reload: `.notes-panel` or `data-unsaved="1"` (`ui.js unsaved()`). Every new editor must mark itself (`unsavedreload.mjs`). |
| iPad top white cast | No full-width top band. `var(--sat)` safe-area only (CLAUDE.md Gotchas, `topcast.mjs`). |
| Kids noteheads too big | Heads must fit one staff space (`easyscore.js`, `kidsheads.mjs`). |
| **Open:** Make it sing uses only the first tempo mark | `singscore.py` keeps the first `tempo`. |
| **Open:** server `structops.play_order` ignores D.S. / D.C. / coda | Only repeats and endings are handled. The web `musicxml.js playOrder` handles all of them. |

## 6. Architecture map
Module lists: CLAUDE.md "Module map" and `docs/architecture.md`. Key pieces:
- **Server** `server/meowsic/`: `items.py`, `staffmove.py` + `*ops.py` (Edit notes), `multipart.py`, `editsafe.py` (sessions, drafts, rebase), `undo.py` / `undolog.py`, `jobs.py` + `runners.py`, `feedback.py`, `backup.py`, `dailycleanup.py`.
- **Web** `web/js/`:
  - `audio.js`: sampled piano; `padVoice` = the soft chord pad.
  - `hands.js`: V / R / L / C part toggles.
  - `chordplay.js`: chord voicing; `chordWindow` = the current chord + the next 3.
  - `easyscore.js`: kids note names.
  - `musicxml.js`: playback with the tempo map and `playOrder` (repeats, D.S. / D.C. / coda / Fine).
  - `update.js`: self-update.
- **transcribe/**: in-repo audio / YouTube transcriber (`driver.py` → `pipeline/`), started by `runners.transcribe_runner`. omr/ and sing/ have their own venvs.
- **Data** `~/Documents/Meowsic`: `meowsic.db`, `items/<id>/.history/`, `history/`, `backups/`, `work/` (`server.log`, job folders), `drafts/`, `certs/`.
- **Live**: https://localhost:5180 (LAN https://192.168.1.50:5180) and https://meowsic-mac.tailf62bf.ts.net (tailnet only).

## 7. User preferences
- Very short replies, in bullets.
- Several questions: say the count first, then ask them one at a time (prefix "2/5").
- Test end-to-end before reporting done. Clean up after tests (close windows, delete test files).
- Light theme, icon-only buttons (aria-label), library opens on Sheets (CLAUDE.md "UI defaults").
- "Deploy" means iPad and iPhone both work afterwards.
- Surface blockers right away; never stall silently.

## 8. Where to look when something fails
| Source | What it tells you |
|---|---|
| `~/Documents/Meowsic/work/server.log` | Live requests and tracebacks (also `~/Library/Logs/Meowsic.log`). |
| Failed-jobs log | Jobs that ended in error (see `scripts/daily-fix.prompt.md` for its path once it lands); job folders are `work/job-<id>/`. |
| Activities (`/api/activity`, Developer → Activities) | Every logged change, with its Undo for 24 h. |
| `~/Documents/Meowsic/backups/` | `pre-deploy-<time>.db` (made by every deploy, kept 24 h) and the newest daily copy. |
| `GET /api/health` | `sha` (checkout) vs `serverSha` (running code), and `shell`. |
| `scripts/feedback.py list` | The user's open requests. |
