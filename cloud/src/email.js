// Email to the admin only (send_email binding: Cloudflare Email Routing can mail only verified addresses, so it is
// sent only to ADMIN_EMAIL, a wrangler secret: no address is in the repo). Every mail is also kept in D1 `email_log` (subject + body) and shown
// on the admin page /admin/mail: without a domain with Email Routing (e.g. on pages.dev / workers.dev) there is no
// EMAIL binding, nothing is sent, and the admin reads alerts and Approve / Reject links there. In dev nothing is sent.
import { isDev } from './auth.js';

const enc = (s) => `=?UTF-8?B?${btoa(String.fromCharCode(...new TextEncoder().encode(s)))}?=`;

function mime(from, to, subject, text) {
  const id = `<${crypto.randomUUID()}@meowsic>`;
  const body = btoa(String.fromCharCode(...new TextEncoder().encode(text))).replace(/.{76}/g, '$&\r\n');
  return [`From: Meowsic <${from}>`, `To: <${to}>`, `Subject: ${enc(subject)}`, `Message-ID: ${id}`, `Date: ${new Date().toUTCString()}`,
    'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', body].join('\r\n');
}

export async function sendAdminMail(env, kind, subject, text) {
  const dev = isDev(env);
  const row = await env.DB.prepare('INSERT INTO email_log(at, kind, subject, body) VALUES (?,?,?,?) RETURNING id')
    .bind(Date.now(), kind, subject, text).first();
  if (dev || !env.EMAIL || !env.MAIL_FROM) return { captured: true, id: row.id };
  try {
    const { EmailMessage } = await import('cloudflare:email');
    await env.EMAIL.send(new EmailMessage(env.MAIL_FROM, env.ADMIN_EMAIL, mime(env.MAIL_FROM, env.ADMIN_EMAIL, subject, text)));
    await env.DB.prepare('UPDATE email_log SET sent=1 WHERE id=?').bind(row.id).run();
    return { sent: true, id: row.id };
  } catch (e) {
    await env.DB.prepare('UPDATE email_log SET error=? WHERE id=?').bind(String(e?.message || e).slice(0, 300), row.id).run();
    return { error: true, id: row.id };
  }
}
