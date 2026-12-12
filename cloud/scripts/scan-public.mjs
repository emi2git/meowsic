// The meowsic repo is PUBLIC. This scans every tracked file (working tree, or a commit with --ref) for things that
// must never be in it, and exits 1 on any hit:
//   personal email addresses (anything but example.com / example.org / noreply), private words (names, user names:
//   never in this repo, not even hashed: a git-ignored list, see below), 32-hex account ids, UUID database ids (other
//   than all zeros), 64-hex strings (token hashes, keys), PEM private keys, Cloudflare API-token-looking strings, real
//   Turnstile keys (only Cloudflare's documented 1x/2x/3x test keys are fine), home-folder paths (/Users/<name>/),
//   real Cloudflare Access team names (<team>.cloudflareaccess.com and "team name, e.g. `…`"), LAN addresses (RFC 1918:
//   10.x, 172.16-31.x, 192.168.x) and Tailscale names (*.ts.net). It also WARNS (no failure) when a commit that is not
//   pushed yet has an author / committer address other than a noreply one.
// Private words: cloud/scripts/scan-public.private (git-ignored, one word per line; copy scan-public.private.example)
// and/or $SCAN_PUBLIC_PRIVATE (comma-separated). Without either the scan warns loudly and fails under CI / --strict.
// Known, reviewed exceptions: cloud/scripts/scan-public.allow (`<path>\t<regex the line must match>`).
//   node cloud/scripts/scan-public.mjs [--ref <commit>] [--strict]        (runs in `cd cloud && npm test`; run it before every push)
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: HERE, encoding: 'utf8' }).trim();
const ref = process.argv.includes('--ref') ? process.argv[process.argv.indexOf('--ref') + 1] : null;

const EMAIL_OK = (m) => /@(.*\.)?example\.(com|org)$/i.test(m) || /^(noreply|no-reply)@/i.test(m) || /@users\.noreply\.github\.com$/i.test(m);
const RULES = [
  ['email', '[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\\.[A-Za-z0-9-]+)*\\.[A-Za-z]{2,}', /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g, (m) => !EMAIL_OK(m)],
  ['UUID id', '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}', /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, (m) => !/^[0-]+$/.test(m)],
  ['64-hex (hash / key)', '[0-9a-fA-F]{64}', /(?<![0-9a-zA-Z])[0-9a-fA-F]{64}(?![0-9a-zA-Z])/g, () => true],
  ['32-hex (account id)', '[0-9a-fA-F]{32}', /(?<![0-9a-zA-Z])[0-9a-fA-F]{32}(?![0-9a-zA-Z])/g, (m) => !/^0+$/.test(m)],
  ['private key', 'BEGIN [A-Z ]*PRIVATE KEY', /BEGIN [A-Z ]*PRIVATE KEY/g, () => true],
  ['API token', '(cfut_|cfat_|cfk_|CLOUDFLARE_API_TOKEN)', /(cfut_|cfat_|cfk_)[A-Za-z0-9_-]{8,}|CLOUDFLARE_API_TOKEN\s*[=:]\s*['"]?[A-Za-z0-9_-]{20,}/g, () => true],
  ['Turnstile key', '0x4A{7}', /0x4A{7}[A-Za-z0-9_-]*/g, () => true],
  // a home folder names its owner: write ~/… or /Users/<you>/ instead (macOS's shared /Users/Shared/ is fine)
  ['home path', '/Users/[^/[:space:]]+/', /\/Users\/[^/\s'"`]+\//g, (m) => !/^\/Users\/(<[^>]+>|Shared|\$\{?USER\}?|\$HOME)\/$/.test(m)],
  // an Access team name is the start of the login URL: only placeholders (<team>, REPLACE_TEAM) and the tests' made-up
  // `team` / `evil` / `meowsic-dev` may appear
  ['Access team', 'cloudflareaccess\\.com', /[A-Za-z0-9<>_-]+\.cloudflareaccess\.com/g, (m) => !/^(<team>|<your-team>|REPLACE_TEAM|team|evil|meowsic-dev)\.cloudflareaccess\.com$/.test(m)],
  ['team name example', 'team name', /team name[^`\n]{0,30}`[^`]+`/gi, (m) => !/`(<[^>]+>|REPLACE_[A-Z_]+)`$/.test(m)],
  // a LAN address (RFC 1918) maps the home network: use 192.0.2.x / 198.51.100.x / 203.0.113.x (documentation) in tests
  ['private IP (RFC 1918)', '(^|[^0-9.])(10\\.[0-9]{1,3}|172\\.(1[6-9]|2[0-9]|3[01])|192\\.168)\\.[0-9]{1,3}\\.[0-9]{1,3}([^0-9.]|$)',
    /(?<![\d.])(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3}(?![\d.])/g, (m) => !/\.0$/.test(m)], // x.x.x.0: a network (10.0.0.0/8), not a host
  // a Tailscale MagicDNS name (<host>.<tailnet>.ts.net) names the machine and the tailnet: placeholders only
  ['tailnet host', '\\.ts\\.net', /[A-Za-z0-9<>_.-]+\.ts\.net\b/g, (m) => !/^(<[^>]+>\.)*<[^>]+>\.ts\.net$/.test(m)],
];

const allow = readFileSync(join(HERE, 'scan-public.allow'), 'utf8').split('\n').filter((l) => l.trim() && !l.startsWith('#'))
  .map((l) => { const [path, re] = l.split('\t'); return { path: new RegExp('^' + path.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*') + '$'), re: new RegExp(re) }; });

function grep(pattern) {
  const args = ['grep', '-I', '-n', '-E', '-e', pattern];
  if (ref) args.push(ref);
  try { return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 256 << 20 }).split('\n').filter(Boolean); } catch (e) { if (e.status === 1) return []; throw e; }
}

// private words (names, user names): from a git-ignored file and / or the environment, never from this repo
const strict = process.argv.includes('--strict') || !!process.env.CI;
const PRIVATE_FILE = join(HERE, 'scan-public.private');
const PRIVATE = new Set([
  ...(existsSync(PRIVATE_FILE) ? readFileSync(PRIVATE_FILE, 'utf8').split('\n') : []),
  ...String(process.env.SCAN_PUBLIC_PRIVATE || '').split(','),
].map((w) => w.trim().toLowerCase()).filter((w) => w && !w.startsWith('#')));
if (!PRIVATE.size) {
  console.error('scan-public: WARNING: no private word list (cloud/scripts/scan-public.private or $SCAN_PUBLIC_PRIVATE):');
  console.error('scan-public: WARNING: names and user names are NOT checked. Copy scan-public.private.example and fill it in.');
  if (strict) process.exit(2);
}
const SELF = /^cloud\/scripts\/scan-public\.(mjs|allow|private\.example)$/; // patterns only (checked by hand: no names, no addresses)

const hits = [];
// names: every word of every tracked text file (third-party vendor code aside)
const files = execFileSync('git', ref ? ['ls-tree', '-r', '--name-only', ref] : ['ls-files'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 << 20 }).split('\n').filter((f) => f && !f.startsWith('web/vendor/') && !SELF.test(f));
for (const f of files) {
  let text;
  try { text = ref ? execFileSync('git', ['show', `${ref}:${f}`], { cwd: ROOT, maxBuffer: 256 << 20 }) : readFileSync(join(ROOT, f)); } catch { continue; }
  if (text.includes(0)) continue; // binary
  const lines = text.toString('utf8').split('\n');
  lines.forEach((line, i) => {
    const low = line.toLowerCase();
    for (const w of PRIVATE) {
      if (low.includes(w) && !allow.some((a) => a.path.test(f) && a.re.test(line))) { hits.push(`${f}:${i + 1}: private word`); break; }
    }
  });
}
for (const [name, ere, re, bad] of RULES) {
  for (const line of grep(ere)) {
    let rest = ref ? line.slice(ref.length + 1) : line;
    const i = rest.indexOf(':'), j = rest.indexOf(':', i + 1);
    const path = rest.slice(0, i), no = rest.slice(i + 1, j), text = rest.slice(j + 1);
    if (SELF.test(path)) continue;
    const found = [...text.matchAll(re)].map((m) => m[0]).filter(bad);
    if (!found.length || allow.some((a) => a.path.test(path) && a.re.test(text))) continue;
    hits.push(`${path}:${no}: ${name}: ${found.slice(0, 3).join(', ').slice(0, 120)}`);
  }
}
// commits not pushed yet: their author / committer address goes public with the push. A warning only (history is
// the user's call); use the GitHub noreply address (git config user.email <id>+<name>@users.noreply.github.com).
if (!ref) {
  let log = '';
  try { log = execFileSync('git', ['log', '--format=%h%x09%ae%x09%ce', 'HEAD', '--not', '--remotes'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch {}
  const bad = log.split('\n').filter(Boolean).map((l) => l.split('\t')).filter(([, a, c]) => !EMAIL_OK(a) || !EMAIL_OK(c));
  for (const [h, a, c] of bad.slice(0, 20)) console.error(`scan-public: WARNING: unpushed commit ${h}: author ${EMAIL_OK(a) ? 'ok' : a}, committer ${EMAIL_OK(c) ? 'ok' : c} (not a noreply address; it becomes public on push)`);
}
if (hits.length) {
  console.log(`scan-public: ${hits.length} hit(s) in tracked files (the repo is public):`);
  for (const h of hits.slice(0, 200)) console.log('  ' + h);
  process.exit(1);
}
console.log(`scan-public: clean (${ref || 'working tree'}, ${RULES.length} rules, ${PRIVATE.size} private words, ${allow.length} allowed lines)`);
