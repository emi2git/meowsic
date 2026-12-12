// Unit tests run inside workerd (Miniflare) with local D1 / R2 from wrangler.toml [env.dev].
// A fresh RSA test key per run: its public half is DEV_JWKS (dev sign-in), the private half signs test JWTs. Fresh Mac
// helper / backup tokens per run too (the Worker gets only their SHA-256). The owner is admin@example.com (never a real
// address in the repo; the real one is a wrangler secret).
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-pool-workers';
import { defineConfig } from 'vitest/config';

export default defineConfig(async () => {
  const migrations = await readD1Migrations('./migrations');
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pub = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key-1', alg: 'RS256', use: 'sig' };
  const priv = { ...privateKey.export({ format: 'jwk' }), kid: 'test-key-1', alg: 'RS256' };
  const macToken = randomBytes(32).toString('hex'), backupToken = randomBytes(32).toString('hex');
  const sha = (t) => createHash('sha256').update(t).digest('hex');
  return {
    plugins: [cloudflareTest({
      wrangler: { configPath: './wrangler.toml', environment: 'dev' },
      miniflare: { bindings: { TEST_MIGRATIONS: migrations, DEV_JWKS: JSON.stringify({ keys: [pub] }), TEST_PRIVATE_JWK: JSON.stringify(priv),
        OWNER_EMAIL: 'admin@example.com', ADMIN_EMAIL: 'admin@example.com',
        TEST_MAC_TOKEN: macToken, TEST_BACKUP_TOKEN: backupToken, MAC_HELPER_TOKEN_SHA256: sha(macToken), MAC_BACKUP_TOKEN_SHA256: sha(backupToken), APPROVAL_SECRET: randomBytes(32).toString('hex') } },
    })],
    test: { setupFiles: ['./test/setup.js'], include: ['test/**/*.test.js'], testTimeout: 20000 },
  };
});
