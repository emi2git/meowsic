import { env, applyD1Migrations } from 'cloudflare:test';
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
// the owner's admin row (in production a SETUP step with the user's own email; never in a committed migration)
await env.DB.prepare("INSERT OR IGNORE INTO users(email, role, status, created_at, note) VALUES (?, 'admin', 'active', 0, 'owner')").bind(env.OWNER_EMAIL).run();
