#!/usr/bin/env node
// Static go-live check (part of `npm test`): R2 is reached ONLY through the Worker, through the meter, in the
// Standard storage class. Fails on: presigned / S3-API URLs, r2.dev or bucket custom-domain URLs, Infrequent Access,
// an entry point (fetch / scheduled) that does not swap in the metered bucket, or raw-binding use outside meter.js.
// The bucket-side half (no r2.dev URL, no custom domain, no lifecycle move to IA) is scripts/golive-r2.sh (the user runs it).
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const bad = [];
const files = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(d, e.name)) : /\.(m?js|html)$/.test(e.name) ? [join(d, e.name)] : []));
const FORBIDDEN = [
  [/createPresignedUrl|presign|X-Amz-(Signature|Credential)|aws4_request|getSignedUrl/i, 'presigned / S3-API URL'],
  [/r2\.cloudflarestorage\.com/i, 'the R2 S3 endpoint'],
  [/\.r2\.dev\b/i, 'an r2.dev public URL'],
  [/InfrequentAccess/, 'the Infrequent Access storage class (retrieval fees)'],
];
for (const f of [...files(join(root, 'src')), ...files(join(root, '..', 'web', 'js')), join(root, '..', 'web', 'index.html'), join(root, '..', 'web', 'sw.js')]) {
  const text = readFileSync(f, 'utf8');
  const rel = f.slice(join(root, '..').length + 1);
  for (const [re, what] of FORBIDDEN) if (re.test(text)) bad.push(`${rel}: ${what}`);
  if (rel.startsWith('cloud/src/') && !rel.endsWith('meter.js')) {
    if (/rawEnv\.FILES|\.resumeMultipartUpload\(/.test(text)) bad.push(`${rel}: R2 outside the meter`);
  }
}
const index = readFileSync(join(root, 'src', 'index.js'), 'utf8');
for (const entry of ['fetch', 'scheduled']) {
  const m = new RegExp(`async ${entry}\\(([^)]*)\\)\\s*\\{([\\s\\S]*?)\\n  \\}`).exec(index);
  if (!m || !/withMeter\(rawEnv\)/.test(m[2]) || /\benv\b/.test(m[1])) bad.push(`cloud/src/index.js: ${entry}() must start with withMeter(rawEnv)`);
}
const toml = readFileSync(join(root, 'wrangler.toml'), 'utf8');
if (/jurisdiction|preview_bucket_name|r2\.dev|custom_domain\s*=\s*true[^\n]*r2/i.test(toml.replace(/#.*$/gm, ''))) bad.push('wrangler.toml: an R2 public / preview setting');
if (bad.length) { console.error('check-r2: FAILED\n  ' + bad.join('\n  ')); process.exit(1); }
console.log('check-r2: ok (R2 only through the metered Worker binding, Standard class, no public / presigned URLs)');
