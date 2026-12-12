// The meowsic repo is PUBLIC. This scans every tracked file (working tree, or a commit with --ref) for things that
// must never be in it, and exits 1 on any hit:
//   personal email addresses (anything but example.com / example.org / noreply), emi2git, old-sync-name, 32-hex account
//   ids, UUID database ids (other than all zeros), 64-hex strings (token hashes, keys), PEM private keys, Cloudflare
//   API-token-looking strings, real Turnstile keys (only Cloudflare's documented 1x/2x/3x test keys are fine).
// Known, reviewed exceptions: cloud/scripts/scan-public.allow (`<path>\t<regex the line must match>`).
//   node cloud/scripts/scan-public.mjs [--ref <commit>]        (runs in `cd cloud && npm test`; run it before every push)
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: HERE, encoding: 'utf8' }).trim();
const ref = process.argv.includes('--ref') ? process.argv[process.argv.indexOf('--ref') + 1] : null;

const EMAIL_OK = (m) => /@(.*\.)?example\.(com|org)$/i.test(m) || /^(noreply|no-reply)@/i.test(m) || /@users\.noreply\.github\.com$/i.test(m);
const RULES = [
  ['email', '[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\\.[A-Za-z0-9-]+)*\\.[A-Za-z]{2,}', /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g, (m) => !EMAIL_OK(m)],
  ['personal name', '(emi2git|old-sync-name)', /emi2git|old-sync-name/gi, () => true],
  ['UUID id', '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}', /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, (m) => !/^[0-]+$/.test(m)],
  ['64-hex (hash / key)', '[0-9a-fA-F]{64}', /(?<![0-9a-zA-Z])[0-9a-fA-F]{64}(?![0-9a-zA-Z])/g, () => true],
  ['32-hex (account id)', '[0-9a-fA-F]{32}', /(?<![0-9a-zA-Z])[0-9a-fA-F]{32}(?![0-9a-zA-Z])/g, (m) => !/^0+$/.test(m)],
  ['private key', 'BEGIN [A-Z ]*PRIVATE KEY', /BEGIN [A-Z ]*PRIVATE KEY/g, () => true],
  ['API token', '(cfut_|cfat_|cfk_|CLOUDFLARE_API_TOKEN)', /(cfut_|cfat_|cfk_)[A-Za-z0-9_-]{8,}|CLOUDFLARE_API_TOKEN\s*[=:]\s*['"]?[A-Za-z0-9_-]{20,}/g, () => true],
  ['Turnstile key', '0x4AAAAAAA', /0x4AAAAAAA[A-Za-z0-9_-]*/g, () => true],
];

const allow = readFileSync(join(HERE, 'scan-public.allow'), 'utf8').split('\n').filter((l) => l.trim() && !l.startsWith('#'))
  .map((l) => { const [path, re] = l.split('\t'); return { path: new RegExp('^' + path.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*') + '$'), re: new RegExp(re) }; });

function grep(pattern) {
  const args = ['grep', '-I', '-n', '-E', '-e', pattern];
  if (ref) args.push(ref);
  try { return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 256 << 20 }).split('\n').filter(Boolean); } catch (e) { if (e.status === 1) return []; throw e; }
}

const hits = [];
for (const [name, ere, re, bad] of RULES) {
  for (const line of grep(ere)) {
    let rest = ref ? line.slice(ref.length + 1) : line;
    const i = rest.indexOf(':'), j = rest.indexOf(':', i + 1);
    const path = rest.slice(0, i), no = rest.slice(i + 1, j), text = rest.slice(j + 1);
    const found = [...text.matchAll(re)].map((m) => m[0]).filter(bad);
    if (!found.length || allow.some((a) => a.path.test(path) && a.re.test(text))) continue;
    hits.push(`${path}:${no}: ${name}: ${found.slice(0, 3).join(', ').slice(0, 120)}`);
  }
}
if (hits.length) {
  console.log(`scan-public: ${hits.length} hit(s) in tracked files (the repo is public):`);
  for (const h of hits.slice(0, 200)) console.log('  ' + h);
  process.exit(1);
}
console.log(`scan-public: clean (${ref || 'working tree'}, ${RULES.length} rules, ${allow.length} allowed lines)`);
