#!/bin/zsh
# Go-live check of the R2 bucket (YOU run it, after `wrangler login`; it only READS bucket settings, changes nothing).
# Cloudflare must never charge: the bucket stays private (files only through the Worker, which meters every call),
# Standard storage class (Infrequent Access has retrieval fees), no r2.dev URL, no custom domain, no lifecycle rule
# that moves objects to Infrequent Access. Also runs the static half (scripts/check-r2.mjs).
#   cd cloud && scripts/golive-r2.sh [bucket]        (default bucket: meowsic-files)
# The output wording of wrangler can change between versions: when a line below says CHECK, read the printed
# answer yourself (and the dashboard: R2 → bucket → Settings).
emulate -L zsh
cd ${0:A:h:h} || exit 2
B=${1:-meowsic-files}
W=(npx --no-install wrangler)
fail=0
node scripts/check-r2.mjs || fail=1
say() { print -r -- "$1"; }
out=$($W r2 bucket dev-url get $B 2>&1); say "r2.dev URL: $out"
if print -r -- "$out" | grep -qi 'disabled\|not enabled'; then say '  ok: r2.dev URL off'
elif print -r -- "$out" | grep -qi 'enabled\|r2\.dev'; then say "  FAIL: turn it off: $W r2 bucket dev-url disable $B"; fail=1
else say '  CHECK: read the answer above (it must say the r2.dev URL is disabled)'; fi
out=$($W r2 bucket domain list $B 2>&1); say "Custom domains: $out"
if print -r -- "$out" | grep -qiE 'domain:|enabled: *(yes|true)'; then say "  FAIL: remove it: $W r2 bucket domain remove $B --domain <name>"; fail=1
else say '  ok / CHECK: there must be no custom domain listed'; fi
out=$($W r2 bucket info $B 2>&1); say "Bucket info: $out"
if print -r -- "$out" | grep -qi 'infrequent'; then say "  FAIL: default class is Infrequent Access: $W r2 bucket update storage-class $B --storage-class Standard"; fail=1
else say '  ok / CHECK: default storage class must be Standard'; fi
out=$($W r2 bucket lifecycle list $B 2>&1); say "Lifecycle rules: $out"
if print -r -- "$out" | grep -qi 'infrequent'; then say "  FAIL: a rule moves objects to Infrequent Access: remove it ($W r2 bucket lifecycle remove $B --name <rule>)"; fail=1
else say '  ok: no move to Infrequent Access'; fi
out=$($W r2 bucket cors list $B 2>&1); say "CORS: $out"
say '  (CORS rules are not needed: the browser never talks to R2 directly. Remove any.)'
(( fail )) && { say 'golive-r2: FAILED (fix the lines above)'; exit 1; }
say 'golive-r2: ok'
