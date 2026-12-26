/** Envío de correos por Resend. Los textos y el diseño están en emails.js. */
import { PROGRAM } from '../pricing.js';

const TIMEOUT_MS = 8000;

export function createMailer({ apiKey, from, test, siteUrl, fetchImpl = fetch }) {
  return {
    /** Devuelve el ID de Resend. `key` evita mandarlo dos veces si se reintenta. */
    async send(to, { key, build }) {
      const { subject, text, html } = build(siteUrl);
      const res = await fetchImpl('https://api.resend.com/emails', {
        method: 'POST', signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'User-Agent': 'pslsc-school', 'Idempotency-Key': key },
        body: JSON.stringify({ from, to: [to], reply_to: PROGRAM.contactEmail, subject: `${test ? '[TEST] ' : ''}${subject}`, text, html }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.id) throw Object.assign(new Error(`Resend ${res.status}`), { status: res.status });
      return data.id;
    },
  };
}
