/**
 * Correos que reciben los padres. Todos con el mismo diseño, copiado de los mails del club en ActiveCampaign: arriba el logo
 * de la Soccer School, título y pie negros con serif, y abajo el escudo del club. Van por Resend (mailer.js) y no por
 * ActiveCampaign: hablan de cobros y tienen que llegar aunque el padre se haya dado de baja de los mails del club.
 *
 *   confirmation  cuando paga: qué pagó, los próximos cobros y la copia de la autorización (Regulación E)
 *   reminder      antes de cada cobro automático
 *   receipt       después de cada cobro automático
 *   failed        cuando un cobro automático no se pudo hacer
 *   ending        cuando se termina una inscripción mensual
 *   unpaid        completó el formulario y no pagó (uno solo por padre)
 *
 * El texto de la confirmación de 2, 3 y 4 meses es del abogado: no cambiarlo. Los montos y fechas salen de lo que aceptó cada padre.
 */
import { PROGRAM, money, longDate, chargesText, termCovered, floridaDate, isOpen } from '../pricing.js';

const escape = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const INK = '#111111';
const AQUA = '#9fede1';
const RED = '#ff0447';   // el mismo fondo que assets/email-header.jpg
const SERIF = "font-family:Georgia,'Times New Roman',Times,serif;font-weight:bold;";
const SANS = 'font-family:Arial,Helvetica,sans-serif;';
const SOCIAL = [
  ['Instagram', 'https://www.instagram.com/portstluciesc'],
  ['X', 'https://x.com/portstluciesc'],
  ['LinkedIn', 'https://www.linkedin.com/company/port-saint-lucie-sc/'],
];

const DAY = 86_400_000;
const REMINDER_DAYS = 14;   // el aviso por escrito, si hace falta, tiene que salir 10 días antes: deja margen si un día falla
const ENDING_DAYS = 5;
export const UNPAID_HOURS = 24;   // cuánto se espera a que pague antes de recordárselo
export const UNPAID_DAYS = 14;    // a los formularios más viejos no se les escribe

const short = (date) => longDate(date).replace(/, \d{4}$/, '');
const names = (reg) => new Intl.ListFormat('en-US').format(reg.children.map((c) => `${c.firstName} ${c.lastName}`));
/** Cobros automáticos que ya entraron (sin contar el pago de la inscripción). */
const paidInstallments = (reg) => (reg.installment_count ? Math.max(0, Math.round((reg.paid_cents - reg.amount_cents) / reg.installment_cents)) : 0);

/*
 * Cada correo es una lista de bloques; de ahí salen la versión con diseño y la de texto plano, así dicen lo mismo.
 *   { tone: 'white' | 'aqua', title, text: [párrafos], rows: [[izquierda, derecha]], box, end: [párrafos], button: [texto, ruta], small: [párrafos] }
 * En un párrafo, ['Negrita', ' resto'] pone en negrita el comienzo.
 */

/** Bienvenida del club (Agustín, 2026-12-26): abre la confirmación. */
const WELCOME = [
  "Thank you for choosing Port St. Lucie SC Soccer School! We're excited to confirm that your registration is complete and your payment has been successfully processed.",
  'We look forward to sharing an exciting journey where children can learn, play, make new friends, and grow through soccer within a professional soccer club.',
  "Our first cycle begins on January 11, 2027, at The Farm in Palm City. We'll be sharing a Family Welcome Guide soon, including the specific training schedule for each age group and all the practical information you'll need to prepare for the start of the program.",
  'Welcome aboard!',
  ['Your journey starts here. Learn. Play. Enjoy.', ''],
];

/** Confirmación: la bienvenida, después lo del abogado, entero y en su orden, y los datos del chico después de la firma. */
function confirmation(reg) {
  const { quote: q, payment } = reg.consent;
  const { from, to } = termCovered(q.months);
  const tuition = q.dueTodayCents - q.jerseyCents - q.taxCents;
  const jersey = q.jerseys === 1 ? 'one required training jersey' : `${q.jerseys} required training jerseys`;
  const [single, one] = [q.installmentDates.length === 0, q.installmentDates.length === 1];
  const tax = `${money(q.taxCents)} in sales tax on the jersey${q.jerseys > 1 ? 's' : ''}`;
  const firstMonth = `${money(tuition)} for ${single ? '1 month of' : 'first-month'} tuition`;
  let detail = `${firstMonth}.`;
  if (q.plan === 'full') detail = `${money(tuition)} for the full season, including ${jersey}, and ${tax}.`;
  else if (q.jerseys) detail = `${firstMonth}, ${money(q.jerseyCents)} for ${jersey}, and ${tax}.`;
  let scheduled = `No further automatic tuition payments are scheduled after ${single ? '' : short(q.installmentDates.at(-1))}.`;
  if (single) scheduled = 'None. This was a one-time payment.';
  if (one) scheduled = `${chargesText(q)}. No further automatic tuition payments are scheduled.`;
  return {
    subject: `Soccer School registration confirmed - ${q.plan === 'full' ? 'Full season' : `${q.months} month${single ? '' : 's'}`}`,
    heading: "You're In! Welcome to PSLSC Soccer School",
    blocks: [
      { text: WELCOME },
      { text: [`Your Port St. Lucie SC Soccer School registration is confirmed for ${short(from)} through ${longDate(to)}.`, [`Paid at registration: ${money(q.dueTodayCents)}`, ` - ${detail}`]] },
      { tone: 'aqua', title: `Scheduled automatic tuition payment${one ? '' : 's'}:`, rows: single || one ? [] : q.installmentDates.map((d) => [`${longDate(d)}:`, money(q.installmentCents)]), end: [scheduled] },
      { title: 'Copy of the payment authorization you accepted at registration', box: payment, end: ['This copy is for your records. No action is needed. For registration or billing questions, email {contact}.'], sign: true },
      {
        tone: 'aqua', title: 'Your registration details',
        rows: reg.children.map((c) => [`${c.firstName} ${c.lastName}`, `Size ${c.size}`]),
        end: [
          ['Training jersey:', ` ${reg.children.some((c) => c.jersey) ? 'expected to be delivered in early February 2027.' : 'you already have it from a previous registration.'}`],
          ['Official game jersey:', ' required to play in games. It is purchased separately for an estimated $75 per child plus applicable sales tax, with payment planned for February.'],
        ],
      },
    ],
  };
}

function reminder(reg, date) {
  const cents = reg.installment_cents;
  return {
    subject: `Upcoming Soccer School payment - ${longDate(date)}`,
    heading: 'Your next payment is coming up.',
    blocks: [
      { text: [`This is a reminder of the next automatic tuition payment for ${names(reg)}, as you authorized at registration.`] },
      { tone: 'aqua', title: 'Next automatic tuition payment:', rows: [[longDate(date), money(cents)]], end: [`Your first payment of ${money(reg.amount_cents)} also included ${reg.consent.quote.jerseys ? 'the training jersey and its sales tax' : 'your registration'}. This one is for tuition only.`] },
      { text: ['PayPal will charge the payment method you selected. No action is needed. For billing questions, email {contact}.'], sign: true },
    ],
  };
}

function receipt(reg, n) {
  const { installmentDates: dates, months } = reg.consent.quote;
  const next = dates[n];
  return {
    subject: `Soccer School payment received - ${longDate(dates[n - 1]).replace(/ \d+,/, '')}`,
    heading: 'We received your payment.',
    blocks: [
      { text: [`Thank you. We received your automatic tuition payment for ${names(reg)}.`] },
      {
        tone: 'aqua', title: 'Payment received:', rows: [[`Payment ${n + 1} of ${months}`, money(reg.installment_cents)]],
        end: [next ? `Next automatic tuition payment: ${money(reg.installment_cents)} on ${longDate(next)}.` : `This was your last payment. No further automatic tuition payments are scheduled. Enrollment continues through ${longDate(termCovered(months).to)}.`],
      },
      { text: ['For billing questions, email {contact}.'], sign: true },
    ],
  };
}

function failed(reg, date) {
  return {
    subject: 'Action needed: Soccer School payment not completed',
    heading: 'Your payment did not go through.',
    blocks: [
      { text: [`We could not collect the automatic tuition payment for ${names(reg)}.`] },
      { tone: 'aqua', title: 'Payment still due:', rows: [[longDate(date), money(reg.installment_cents)]], end: ['Please check the payment method in your PayPal account. PayPal may try the charge again.'] },
      { text: ['To pay another way, or if you have any questions, email {contact}.'], sign: true },
    ],
  };
}

function ending(reg) {
  const to = longDate(termCovered(reg.consent.quote.months).to);
  return {
    subject: `Your Soccer School enrollment ends on ${to}`,
    heading: 'Your enrollment is ending soon.',
    blocks: [
      { text: [`The enrollment for ${names(reg)} ends on ${to}. Thank you for being part of the Soccer School.`] },
      { tone: 'aqua', title: 'No more payments', end: ['Enrollment does not renew automatically, and no further tuition payments are scheduled.'] },
      { text: ['If you have questions about continuing, email {contact}.'], sign: true },
    ],
  };
}

/** Invita a inscribirse, así que lleva dirección postal y cómo no recibir más (ley CAN-SPAM). */
function unpaid(reg, today) {
  const kids = names(reg);
  return {
    subject: 'Your Soccer School registration is not complete',
    heading: "Don't miss your spot!",
    blocks: [
      {
        text: [
          `You started the Soccer School registration for ${kids}, but we have not received your payment yet, so the registration is not complete.`,
          ['Spots are limited', ', and a spot is only reserved once the payment goes through.'],
        ],
        button: ['COMPLETE REGISTRATION', '/register'],
      },
      {
        tone: 'aqua', title: 'Your options, per child:',
        rows: [['Full season, one payment', `${money(PROGRAM.program.cents)} + tax`], ['Monthly, 1 to 4 months', `${money(PROGRAM.month.cents)} per month`]],
        end: [
          `The training jersey is included in the full season. With the monthly option, it is paid with the first month (${money(PROGRAM.jersey.cents)} + tax).`,
          ...(today < PROGRAM.termStarts[0] ? [`The season starts on ${longDate(PROGRAM.termStarts[0])}, at The Farm in Palm City.`] : []),
        ],
      },
      {
        text: ['You will need to fill in the form again. It takes about 3 minutes.', 'Did you have a problem paying, or do you think you already paid? Do not pay again. Reply to this email or write to {contact} and we will help you.'],
        sign: true,
        small: ['This is the only reminder we will send you about this registration. If you do not want to receive emails like this one, reply and let us know.', `Port St. Lucie SC, ${PROGRAM.officeAddress}`],
      },
    ],
  };
}

const SIGN = ['Thank you,', 'Port St. Lucie SC Soccer School', 'Operated by Ebenezer Sports Academy LLC'];
const flat = (t) => (Array.isArray(t) ? t.join('') : t).replace('{contact}', PROGRAM.contactEmail);

function plainText(hi, blocks, siteUrl) {
  return [hi, ...blocks.flatMap(({ title, text = [], rows = [], box, end = [], button, sign, small = [] }) => {
    const body = [...text.map(flat), ...rows.map((r) => r.join(' ')), ...(box ? [box] : []), ...end.map(flat), ...(button ? [`${button[0]}: ${siteUrl}${button[1]}`] : [])];
    // El título y su única frase van juntos en un renglón
    return [...(title && title.endsWith(':') && body.length === 1 ? [`${title} ${body[0]}`] : [...(title ? [title] : []), ...body]), ...(sign ? SIGN : []), ...small];
  })].join('\n\n');
}

// Tablas y estilos en línea: es lo único que respetan todos los programas de correo (Outlook incluido).
function design({ subject, heading, hi, blocks }, siteUrl) {
  const row = (bg, padding, html) => `<tr><td style="background:${bg};padding:${padding};${SANS}">${html}</td></tr>`;
  const mail = `<a href="mailto:${PROGRAM.contactEmail}" style="color:${INK};font-weight:bold;">${PROGRAM.contactEmail}</a>`;
  const rich = (t) => (Array.isArray(t) ? `<strong>${escape(t[0])}</strong>${escape(t[1])}` : escape(t)).replace('{contact}', mail);
  const p = (t, style = '') => `<p style="margin:0 0 14px;font-size:16px;line-height:1.55;color:${INK};${style}">${rich(t)}</p>`;
  const crest = (height) => `<img src="${escape(siteUrl)}/assets/email-crest.png" alt="Port St. Lucie SC" height="${height}" style="display:block;margin:0 auto;height:${height}px;width:auto;border:0;">`;
  const banner = `<img src="${escape(siteUrl)}/assets/email-header.jpg" alt="PSLSC Soccer School. Your journey starts here." width="600" style="display:block;width:100%;height:auto;border:0;${SANS}font-size:22px;font-weight:bold;color:${AQUA};">`;
  const table = (rows) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 14px;background:#ffffff;border-radius:8px;">${rows.map((cells, i) => `<tr>${cells.map((text, j) => `<td align="${j ? 'right' : 'left'}" style="padding:13px 18px;${i ? 'border-top:1px solid #d9efeb;' : ''}${SANS}font-size:16px;font-weight:bold;color:${INK};">${escape(text)}</td>`).join('')}</tr>`).join('')}</table>`;
  const boxed = (text) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 22px;"><tr><td style="padding:16px 18px;border:1px solid #d8dcdf;border-left:4px solid ${AQUA};${SANS}font-size:15px;line-height:1.55;color:${INK};">${escape(text)}</td></tr></table>`;
  const link = ([label, path]) => `<table role="presentation" cellpadding="0" cellspacing="0" align="center" style="margin:8px auto 18px;"><tr><td align="center" style="background:${INK};border-radius:30px;"><a href="${escape(siteUrl)}${path}" style="display:inline-block;padding:16px 34px;${SANS}font-size:16px;font-weight:bold;color:${AQUA};text-decoration:none;">${escape(label)}</a></td></tr></table>`;
  const block = ({ tone, title, text = [], rows = [], box, end = [], button, sign, small = [] }, i) => row(tone === 'aqua' ? AQUA : '#ffffff', tone === 'aqua' ? '28px 32px 14px' : '32px 32px 18px', [
    i ? '' : p(hi),
    title ? `<h2 style="margin:0 0 12px;${SERIF}font-size:21px;line-height:1.25;color:${INK};">${escape(title)}</h2>` : '',
    ...text.map((t) => p(t)), rows.length ? table(rows) : '', box ? boxed(box) : '', ...end.map((t) => p(t)), button ? link(button) : '',
    sign ? `${p(SIGN[0], 'margin-bottom:4px;')}<p style="margin:0 0 4px;${SERIF}font-size:19px;color:${INK};">${SIGN[1]}</p>${p(SIGN[2], 'font-size:14px;')}` : '',
    ...small.map((t) => p(t, 'font-size:13px;color:#5b5b5b;')),
  ].join(''));
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="format-detection" content="telephone=no,date=no,address=no,email=no"><title>${escape(subject)}</title></head>
<body style="margin:0;padding:0;background:#000000;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#000000;"><tr><td align="center" style="padding:0;">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background:#ffffff;">
${row(RED, '0', banner)}
${row('#000000', '28px 32px 30px', `<h1 style="margin:0;${SERIF}font-size:30px;line-height:1.2;color:#ffffff;">${escape(heading)}</h1>`)}
${blocks.map(block).join('\n')}
${row('#000000', '30px 32px', `${crest(84)}<p style="margin:18px 0 0;text-align:center;font-size:14px;line-height:1.6;color:#ffffff;">${SOCIAL.map(([name, url]) => `<a href="${url}" style="color:${AQUA};text-decoration:none;">${name}</a>`).join(' &nbsp;|&nbsp; ')}</p><p style="margin:10px 0 0;text-align:center;font-size:13px;"><a href="https://portstluciesc.com" style="color:#ffffff;text-decoration:none;">portstluciesc.com</a></p>`)}
</table>
</td></tr></table>
</body>
</html>`;
}

/** Correo listo para mandar: { subject, text, html }. `siteUrl` es de donde se carga el escudo. */
function build(reg, mail, siteUrl) {
  const hi = `Hi ${reg.parent_first_name},`;
  return { subject: mail.subject, text: plainText(hi, mail.blocks, siteUrl), html: design({ ...mail, hi }, siteUrl) };
}

/**
 * Correos que esta inscripción ya tendría que haber recibido, según cómo está hoy: [{ key, build }]. No depende de qué
 * evento los disparó: el que llama saltea los que ya salieron (por `key`), así que nada se pierde ni se repite.
 */
export function dueEmails(reg, now) {
  const q = reg.consent?.quote;
  if (!['active', 'paid', 'past_due'].includes(reg.status) || !reg.consent?.payment || !q?.months) return [];
  const today = floridaDate(now);
  const daysTo = (date) => (Date.parse(date) - Date.parse(today)) / DAY;
  const due = (key, mail) => ({ key, build: (siteUrl) => build(reg, mail, siteUrl) });
  const out = [due(`authorization_email:${reg.id}`, confirmation(reg))];
  const paid = paidInstallments(reg);
  const next = q.installmentDates[paid];
  for (let n = 1; n <= paid; n += 1) out.push(due(`email:receipt-${n}:${reg.id}`, receipt(reg, n)));
  if (next && reg.status === 'past_due') out.push(due(`email:failed-${paid + 1}:${reg.id}`, failed(reg, next)));
  // Al que se anotó hace menos de 3 días, la confirmación ya le dijo lo mismo.
  if (next && reg.status === 'active' && daysTo(next) > 0 && daysTo(next) <= REMINDER_DAYS && now - Date.parse(reg.created_at) > 3 * DAY) {
    out.push(due(`email:reminder-${paid + 1}:${reg.id}`, reminder(reg, next)));
  }
  const left = daysTo(termCovered(q.months).to);
  if (reg.plan === 'month' && reg.status === 'paid' && left >= 0 && left <= ENDING_DAYS) out.push(due(`email:ending:${reg.id}`, ending(reg)));
  return out;
}

/** Recordatorio para el que completó el formulario y no pagó: { key, build }, o null si ya no se puede inscribir. */
export function unpaidEmail(reg, now) {
  const today = floridaDate(now);
  return isOpen(today) ? { key: `email:unpaid:${reg.id}`, build: (siteUrl) => build(reg, unpaid(reg, today), siteUrl) } : null;
}
