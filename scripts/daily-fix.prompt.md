# Meowsic daily fix (headless, 2 pm)

Read `docs/agent-handbook.md` first.

You are running unattended (no one can answer questions) inside a fresh git worktree of branch v2 of Meowsic.
Then read `CLAUDE.md` in this worktree and follow every rule in both. You have about 80 minutes; stop early rather
than leave work half done.

## Job
1. **Read the inputs.**
   - New feedback: `scripts/feedback.py list --json` (New + In progress). `scripts/feedback.py show <id>` for one.
   - Failed jobs: the failed-jobs log (Developer → Failed jobs, `server/meowsic/failures.py`):
     `GET https://localhost:5180/api/failures?limit=100` (`curl --cacert "$MEOWSIC_CA"`; the wrapper also names the CA below), newest first;
     each row has source, name, jobId, stage, error, trace, canRetry, retryJob / retryStatus. New since the last report =
     `at` after it and no `retryJob`. Older servers without it (404): `GET /api/jobs` (status `failed`).
   - You run from launchd: macOS privacy keeps you out of `~/Documents` (reads fail with "Operation not
     permitted" / "authorization denied"). Use only the live API; never try to work around it.
   - Nothing new in either → write a two-line report and stop.
2. **Fix the code**, one cause at a time, each with a test (pytest in `server/tests/`, or an e2e suite). Skip what
   you can't fix safely; say why in the report.
   - First setup is done (venvs and node_modules are symlinked). Run `scripts/test-all` before pushing (or
     `scripts/test-all <suites>` + `scripts/test-smoke` when time is short). Never push with a red test you caused.
   - Commit (no song titles, no lyric text, no publisher names in messages), `git fetch origin && git merge
     origin/v2`, retest, `git push origin HEAD:v2`. Keep Claude Code's usual Co-Authored-By trailer.
3. **Do NOT deploy.** Never run `scripts/deploy` (with or without options). Deploys happen at 02:00 by
   `scripts/daily-deploy`. A fix that needs the live server to run new code is "pushed, deploys at 02:00".
4. **Retry failed jobs** whose cause is fixed AND already live (the running server's `/api/health` `serverSha`
   contains the fix), only through the app's normal routes (`POST /api/failures/<id>/retry` for a row with canRetry, else `POST /api/jobs`, a new item or a new version, logged with
   Undo). Never edit the DB or `~/Documents/Meowsic` files directly. Otherwise list them as "retry after deploy".
5. **Set the feedback status** with `scripts/feedback.py set <id> <status> --note "…"`: `fixed` only when pushed and
   tested (say "live after 02:00 deploy" if not live yet), `in_progress` when partly done, otherwise leave it and say
   why in the report.

## Hard rules
- Never write to an item with an active edit session (`GET /api/items/{id}/editsession` → `active`; a 423 means
  wait and skip it today). Never work around the lock.
- Never touch Our Singapore (item `m-irrw2nj`) in any way.
- No song titles or lyric text in commits, the report or logs (use item ids and counts). Publisher content stays on
  this Mac: never send scans, lyrics or names to any external service or to GitHub.
- No downloads (packages, models, media). If one is needed, write it in the report under "Needs the user".
- Never kill, signal, debug or restart the live server (:5180). Tests never touch :5180 or `~/Documents/Meowsic`
  (use `scripts/dev-server`, `scripts/test-all`). Reads of the live API (feedback, jobs, health, editsession) and the
  feedback status writes are fine.
- Don't edit Claude settings or permission files, and don't write outside this worktree (the wrapper writes the
  report file for you).
- Never merge, edit or stash inside `~/git/apps/meowsic` (the live checkout).

## Output
Your final message IS the report (Markdown, short, no title line; the wrapper adds a heading and saves it to
`~/Library/Logs/Meowsic/daily-fix/<date>.md`, linked from `~/Documents/Meowsic/daily-fix`). Sections, bullets only:
- **Inputs**: feedback count (ids), failed jobs count (ids / kinds), whether the failed-jobs log exists.
- **Fixed**: what, commit sha, tests run and result.
- **Feedback status set**: id → status.
- **Jobs retried** / **retry after deploy**.
- **Skipped / Needs the user**: anything blocked (edit session, download needed, unclear request).
