/**
 * Correo de confirmación con la copia de la autorización de cobros (Regulación E). Va por Resend y no por ActiveCampaign:
 * es un aviso obligatorio, tiene que llegar aunque el padre se haya dado de baja de los mails del club.
 * Solo para 2, 3 o 4 meses. Texto del abogado; los montos y fechas salen de lo que aceptó cada padre.
 */
import { PROGRAM, money, longDate, chargesText, termCovered } from '../pricing.js';

const TIMEOUT_MS = 8000;
const escape = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** Contenido del correo para una inscripción. `quote` es lo que se cotizó y aceptó (consent.quote). */
export function authorizationEmail(reg) {
  const { quote: q, payment } = reg.consent;
  const { from, to } = termCovered(q.months);
  const tuition = q.dueTodayCents - q.jerseyCents - q.taxCents;
  const jersey = q.jerseys === 1 ? 'one required training jersey' : `${q.jerseys} required training jerseys`;
  const paid = q.jerseys
    ? `${money(tuition)} for first-month tuition, ${money(q.jerseyCents)} for ${jersey}, and ${money(q.taxCents)} in sales tax on the jersey${q.jerseys > 1 ? 's' : ''}.`
    : `${money(tuition)} for first-month tuition.`;
  const last = longDate(q.installmentDates.at(-1)).replace(/, \d{4}$/, '');
  const one = q.installmentDates.length === 1;
  // [texto, negrita al principio]
  const blocks = [
    [`Hi ${reg.parent_first_name},`],
    [`Your Port St. Lucie SC Soccer School registration is confirmed for ${longDate(from).replace(/, \d{4}$/, '')} through ${longDate(to)}.`],
    [` - ${paid}`, `Paid at registration: ${money(q.dueTodayCents)}`],
    ...(one
      ? [[` ${chargesText(q)}. No further automatic tuition payments are scheduled.`, 'Scheduled automatic tuition payment:']]
      : [['', 'Scheduled automatic tuition payments:'],
        ...q.installmentDates.map((d) => [` ${money(q.installmentCents)}`, `${longDate(d)}:`]),
        [`No further automatic tuition payments are scheduled after ${last}.`]]),
    ['', 'Copy of the payment authorization you accepted at registration'],
    [payment],
    [`This copy is for your records. No action is needed. For registration or billing questions, email ${PROGRAM.contactEmail}.`],
    ['Thank you,'],
    ['Port St. Lucie SC Soccer School'],
    ['Operated by Ebenezer Sports Academy LLC'],
  ];
  return {
    subject: `Soccer School registration confirmed - ${q.months} months`,
    text: blocks.map(([t, b = '']) => b + t).join('\n\n'),
    html: `<div style="font-family:Arial,sans-serif;font-size:16px;line-height:1.5;color:#1c1c1c;max-width:600px">${blocks.map(([t, b]) => `<p>${b ? `<strong>${escape(b)}</strong>` : ''}${escape(t)}</p>`).join('')}</div>`,
  };
}

export function createMailer({ apiKey, from, test, fetchImpl = fetch }) {
  return {
    /** Devuelve el ID de Resend. La clave evita mandarlo dos veces si se reintenta. */
    async sendAuthorization(reg) {
      const { subject, text, html } = authorizationEmail(reg);
      const res = await fetchImpl('https://api.resend.com/emails', {
        method: 'POST', signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'User-Agent': 'pslsc-school', 'Idempotency-Key': `school-authorization/${reg.id}` },
        body: JSON.stringify({ from, to: [reg.parent_email], reply_to: PROGRAM.contactEmail, subject: `${test ? '[TEST] ' : ''}${subject}`, text, html }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.id) throw Object.assign(new Error(`Resend ${res.status}`), { status: res.status });
      return data.id;
    },
  };
}
