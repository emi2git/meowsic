// Shared by the e2e scripts (run.mjs, full.mjs): free port, the dev sign-in key + JWT (like Access), synthetic
// PNG pages and MusicXML (no real music), a tiny check() counter, and the wrangler / process helpers.
import { spawn, execFileSync } from 'node:child_process';
import { generateKeyPairSync, createSign, randomBytes } from 'node:crypto';
const approvalSecret = randomBytes(32).toString('hex'); // per run: never a fixed value in the repo
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import zlib from 'node:zlib';

export const CLOUD = join(dirname(fileURLToPath(import.meta.url)), '..');
export const REPO = join(CLOUD, '..');
export const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
export const ADMIN = 'admin@example.com'; // the test owner; the real one is a wrangler secret, never in the repo
export const MAC_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
export const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';

export const counts = { passes: 0, failures: 0 };
export const check = (ok, what) => { if (ok) { counts.passes++; console.log(`  ok   ${what}`); } else { counts.failures++; console.log(`  FAIL ${what}`); } return !!ok; };

export const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- test key + JWT (like Access) ----------
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
export const jwks = JSON.stringify({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'e2e-key', alg: 'RS256', use: 'sig' }] });
const b64u = (b) => Buffer.from(b).toString('base64url');
export function jwt(email) {
  const t = Math.floor(Date.now() / 1000);
  const body = `${b64u(JSON.stringify({ alg: 'RS256', kid: 'e2e-key', typ: 'JWT' }))}.${b64u(JSON.stringify({ aud: ['meowsic-dev-aud'], iss: 'https://meowsic-dev.local', email, iat: t, nbf: t, exp: t + 3600 }))}`;
  return `${body}.${createSign('RSA-SHA256').update(body).sign(privateKey).toString('base64url')}`;
}

// ---------- a synthetic sheet image (PNG with stripes, no real music); `gap` changes the bytes ----------
export function makePng(w = 240, h = 320, gap = 40) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 3 + 1)] = 0; for (let x = 0; x < w; x++) { const v = (y % gap < 2) ? 30 : 250; raw.fill(v, y * (w * 3 + 1) + 1 + x * 3, y * (w * 3 + 1) + 4 + x * 3); } }
  const crc = (buf) => { let c, crcT = []; for (let n = 0; n < 256; n++) { c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcT[n] = c >>> 0; } let x = 0xffffffff; for (const b of buf) x = crcT[(x ^ b) & 255] ^ (x >>> 8); return (x ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const l = Buffer.alloc(4); l.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

export const XML = (step) => `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="3.1"><work><work-title>E2E tune</work-title></work><part-list><score-part id="P1"><part-name>Music</part-name></score-part></part-list><part id="P1"><measure number="1"><attributes><divisions>1</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes><note><pitch><step>${step}</step><octave>4</octave></pitch><duration>4</duration><type>whole</type></note></measure></part></score-partwise>`;

// ---------- wrangler (local only) ----------
export const wrangler = (args, opts = {}) => execFileSync('npx', ['wrangler', ...args], { cwd: CLOUD, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, WRANGLER_SEND_METRICS: 'false' }, maxBuffer: 64 << 20, ...opts });

/** `wrangler dev --env dev --local` on 127.0.0.1:<port> with state in `persist`; resolves when it answers. */
export async function startWorker({ port, persist, envFile }) {
  if (port === 5180) throw new Error('refusing the live port');
  const base = `http://localhost:${port}`;
  const proc = spawn('npx', ['wrangler', 'dev', '--env', 'dev', '--local', '--ip', '127.0.0.1', '--port', String(port), '--persist-to', persist, '--env-file', envFile, '--show-interactive-dev-session=false', '--log-level', 'warn'],
    { cwd: CLOUD, stdio: ['ignore', 'pipe', 'pipe'], detached: true, env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
  let out = '';
  proc.stdout.on('data', (d) => { out += d; }); proc.stderr.on('data', (d) => { out += d; });
  for (let i = 0; ; i++) {
    try { const r = await fetch(`${base}/request-access`); if (r.status === 200) break; } catch {}
    if (i > 120 || proc.exitCode !== null) throw new Error('wrangler dev did not start:\n' + out.slice(-2000));
    await sleep(500);
  }
  return { proc, base, log: () => out };
}

/** Stop a process started with detached: true (its whole group), politely then for good. */
export async function stopGroup(proc) {
  if (!proc || proc.exitCode !== null) return;
  try { process.kill(-proc.pid, 'SIGTERM'); } catch {}
  for (let i = 0; i < 20 && proc.exitCode === null; i++) await sleep(100);
  try { process.kill(-proc.pid, 'SIGKILL'); } catch {}
}

/** The --env-file (.dev.vars) of a test Worker: the test key's public half, the owner / admin (example.com), extras. */
export const devVars = (extra = {}) => Object.entries({ DEV_JWKS: jwks, OWNER_EMAIL: ADMIN, ADMIN_EMAIL: ADMIN, APPROVAL_SECRET: approvalSecret, ...extra }).map(([k, v]) => `${k}='${v}'`).join('\n') + '\n';

/** Migrations + the owner's admin row (in production a SETUP step with the user's own email). */
export function freshD1(persist) {
  wrangler(['d1', 'migrations', 'apply', 'DB', '--local', '--env', 'dev', '--persist-to', persist]);
  wrangler(['d1', 'execute', 'DB', '--local', '--env', 'dev', '--persist-to', persist, '--command', `INSERT OR IGNORE INTO users(email, role, status, created_at, note) VALUES ('${ADMIN}', 'admin', 'active', 0, 'owner')`]);
}
