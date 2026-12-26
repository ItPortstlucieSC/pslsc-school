/**
 * Correo de confirmación con la copia de la autorización de pago. Lo recibe todo el que paga, con el mismo diseño.
 * Va por Resend y no por ActiveCampaign: con cobros automáticos es un aviso obligatorio (Regulación E) y tiene que llegar
 * aunque el padre se haya dado de baja de los mails del club. Los montos y fechas salen de lo que aceptó cada padre.
 * El texto de 2, 3 y 4 meses es del abogado: no cambiarlo. El de un solo pago (temporada completa o 1 mes) sigue el mismo modelo.
 * El diseño copia el de los mails del club en ActiveCampaign (encabezado y pie negros, escudo aqua, títulos con serif).
 */
import { PROGRAM, money, longDate, chargesText, termCovered } from '../pricing.js';

const TIMEOUT_MS = 8000;
const escape = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const INK = '#111111';
const AQUA = '#9fede1';
const SERIF = "font-family:Georgia,'Times New Roman',Times,serif;font-weight:bold;";
const SANS = 'font-family:Arial,Helvetica,sans-serif;';
const SOCIAL = [
  ['Instagram', 'https://www.instagram.com/portstluciesc'],
  ['X', 'https://x.com/portstluciesc'],
  ['LinkedIn', 'https://www.linkedin.com/company/port-saint-lucie-sc/'],
];

/** Los textos del correo, en partes. De acá salen la versión con diseño y la de texto plano, así dicen lo mismo. */
function content(reg) {
  const { quote: q, payment } = reg.consent;
  const { from, to } = termCovered(q.months);
  const tuition = q.dueTodayCents - q.jerseyCents - q.taxCents;
  const jersey = q.jerseys === 1 ? 'one required training jersey' : `${q.jerseys} required training jerseys`;
  const one = q.installmentDates.length === 1;
  const single = !q.installmentDates.length;
  const tax = `${money(q.taxCents)} in sales tax on the jersey${q.jerseys > 1 ? 's' : ''}`;
  const firstMonth = `${money(tuition)} for ${single ? '1 month of' : 'first-month'} tuition`;
  return {
    subject: `Soccer School registration confirmed - ${q.plan === 'full' ? 'Full season' : `${q.months} month${single ? '' : 's'}`}`,
    hi: `Hi ${reg.parent_first_name},`,
    confirmed: `Your Port St. Lucie SC Soccer School registration is confirmed for ${longDate(from).replace(/, \d{4}$/, '')} through ${longDate(to)}.`,
    paid: `Paid at registration: ${money(q.dueTodayCents)}`,
    paidDetail: q.plan === 'full'
      ? `${money(tuition)} for the full season, including ${jersey}, and ${tax}.`
      : q.jerseys ? `${firstMonth}, ${money(q.jerseyCents)} for ${jersey}, and ${tax}.` : `${firstMonth}.`,
    scheduled: `Scheduled automatic tuition payment${one ? '' : 's'}:`,
    charges: one || single ? null : q.installmentDates.map((d) => [`${longDate(d)}:`, money(q.installmentCents)]),
    scheduledEnd: single ? 'None. This was a one-time payment.' : one
      ? `${chargesText(q)}. No further automatic tuition payments are scheduled.`
      : `No further automatic tuition payments are scheduled after ${longDate(q.installmentDates.at(-1)).replace(/, \d{4}$/, '')}.`,
    copyTitle: 'Copy of the payment authorization you accepted at registration',
    payment,
    records: 'This copy is for your records. No action is needed. For registration or billing questions, email',
    thanks: 'Thank you,',
    sign: 'Port St. Lucie SC Soccer School',
    operator: 'Operated by Ebenezer Sports Academy LLC',
  };
}

function plainText(c) {
  return [
    c.hi, c.confirmed, `${c.paid} - ${c.paidDetail}`,
    ...(c.charges ? [c.scheduled, ...c.charges.map((x) => x.join(' ')), c.scheduledEnd] : [`${c.scheduled} ${c.scheduledEnd}`]),
    c.copyTitle, c.payment, `${c.records} ${PROGRAM.contactEmail}.`, c.thanks, c.sign, c.operator,
  ].join('\n\n');
}

// Tablas y estilos en línea: es lo único que respetan todos los programas de correo (Outlook incluido).
function design(c, siteUrl) {
  const row = (bg, padding, html) => `<tr><td style="background:${bg};padding:${padding};${SANS}">${html}</td></tr>`;
  const p = (text, style = '') => `<p style="margin:0 0 14px;font-size:16px;line-height:1.55;color:${INK};${style}">${text}</p>`;
  const title = (text, color = INK) => `<h2 style="margin:0 0 12px;${SERIF}font-size:21px;line-height:1.25;color:${color};">${text}</h2>`;
  const crest = (height) => `<img src="${escape(siteUrl)}/assets/email-crest.png" alt="Port St. Lucie SC" height="${height}" style="display:block;margin:0 auto;height:${height}px;width:auto;border:0;">`;
  const charges = c.charges && `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 14px;background:#ffffff;border-radius:8px;">${c.charges.map(([date, amount], i) => `<tr>${[[date, 'left'], [amount, 'right']].map(([text, align]) => `<td align="${align}" style="padding:13px 18px;${i ? 'border-top:1px solid #d9efeb;' : ''}${SANS}font-size:16px;font-weight:bold;color:${INK};">${escape(text)}</td>`).join('')}</tr>`).join('')}</table>`;
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="format-detection" content="telephone=no,date=no,address=no,email=no"><title>${escape(c.subject)}</title></head>
<body style="margin:0;padding:0;background:#000000;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#000000;"><tr><td align="center" style="padding:0;">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background:#ffffff;">
${row('#000000', '30px 32px 22px', crest(110))}
${row('#000000', '0 32px 32px', `<p style="margin:0 0 8px;font-size:14px;font-weight:bold;color:${AQUA};">Soccer School</p><h1 style="margin:0;${SERIF}font-size:30px;line-height:1.2;color:#ffffff;">Your registration is confirmed.</h1>`)}
${row('#ffffff', '32px 32px 18px', p(escape(c.hi)) + p(escape(c.confirmed)) + p(`<strong>${escape(c.paid)}</strong> - ${escape(c.paidDetail)}`))}
${row(AQUA, '28px 32px 14px', title(escape(c.scheduled)) + (charges || '') + p(escape(c.scheduledEnd)))}
${row('#ffffff', '32px 32px 18px', `${title(escape(c.copyTitle))}<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 22px;"><tr><td style="padding:16px 18px;border:1px solid #d8dcdf;border-left:4px solid ${AQUA};${SANS}font-size:15px;line-height:1.55;color:${INK};">${escape(c.payment)}</td></tr></table>${p(`${escape(c.records)} <a href="mailto:${PROGRAM.contactEmail}" style="color:${INK};font-weight:bold;">${PROGRAM.contactEmail}</a>.`)}${p(escape(c.thanks), 'margin-bottom:4px;')}<p style="margin:0 0 4px;${SERIF}font-size:19px;color:${INK};">${escape(c.sign)}</p>${p(escape(c.operator), 'font-size:14px;')}`)}
${row('#000000', '30px 32px', `${crest(84)}<p style="margin:18px 0 0;text-align:center;font-size:14px;line-height:1.6;color:#ffffff;">${SOCIAL.map(([name, url]) => `<a href="${url}" style="color:${AQUA};text-decoration:none;">${name}</a>`).join(' &nbsp;|&nbsp; ')}</p><p style="margin:10px 0 0;text-align:center;font-size:13px;"><a href="https://portstluciesc.com" style="color:#ffffff;text-decoration:none;">portstluciesc.com</a></p>`)}
</table>
</td></tr></table>
</body>
</html>`;
}

/** Contenido del correo para una inscripción. `siteUrl` es de donde se carga el escudo. */
export function authorizationEmail(reg, siteUrl) {
  const c = content(reg);
  return { subject: c.subject, text: plainText(c), html: design(c, siteUrl) };
}

export function createMailer({ apiKey, from, test, siteUrl, fetchImpl = fetch }) {
  return {
    /** Devuelve el ID de Resend. La clave evita mandarlo dos veces si se reintenta. */
    async sendAuthorization(reg) {
      const { subject, text, html } = authorizationEmail(reg, siteUrl);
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
