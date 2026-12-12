// Unit tests run inside workerd (Miniflare) with local D1 / R2 from wrangler.toml [env.dev].
// A fresh RSA test key per run: its public half is DEV_JWKS (dev sign-in), the private half signs test JWTs.
import { generateKeyPairSync } from 'node:crypto';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-pool-workers';
import { defineConfig } from 'vitest/config';

export default defineConfig(async () => {
  const migrations = await readD1Migrations('./migrations');
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pub = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key-1', alg: 'RS256', use: 'sig' };
  const priv = { ...privateKey.export({ format: 'jwk' }), kid: 'test-key-1', alg: 'RS256' };
  return {
    plugins: [cloudflareTest({
      wrangler: { configPath: './wrangler.toml', environment: 'dev' },
      miniflare: { bindings: { TEST_MIGRATIONS: migrations, DEV_JWKS: JSON.stringify({ keys: [pub] }), TEST_PRIVATE_JWK: JSON.stringify(priv) } },
    })],
    test: { setupFiles: ['./test/setup.js'], include: ['test/**/*.test.js'], testTimeout: 20000 },
  };
});
