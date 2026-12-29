// Manda a un mail los correos que puede recibir un padre, con datos de ejemplo. Sin número manda todos; con número, solo ese
// (1 = temporada completa, 2 a 5 = 1 a 4 meses, y así en el orden de SAMPLES).
// Uso: node --env-file=.env.local tools/email-samples.mjs mi@mail.com [número]   (necesita RESEND_API_KEY)
import { pathToFileURL } from 'node:url';
import { quote, authorizationText, PROGRAM } from '../pricing.js';
import { dueEmails, unpaidEmail } from '../server/emails.js';
import { createMailer } from '../server/mailer.js';

let count = 0;

/** Inscripción de ejemplo de `months` meses (0 = temporada completa), con `paid` cobros automáticos hechos. */
function sample(months, { paid = 0, status, today = '2026-12-26' } = {}) {
  const q = quote(months ? 'month' : 'full', 1, '2026-12-26', { months: months || 1 });
  const reg = {
    id: `sample-${Date.now()}-${count += 1}`, plan: q.plan, created_at: '2026-12-26T15:00:00Z', parent_first_name: 'Jane',
    status: status || (paid === q.installmentCount ? 'paid' : 'active'),
    children: [{ firstName: 'Leo', lastName: 'Smith', size: 'Youth M', jersey: true }],
    amount_cents: q.dueTodayCents, installment_cents: q.installmentCents, installment_count: q.installmentCount,
    paid_cents: q.dueTodayCents + paid * q.installmentCents, consent: { quote: q, payment: authorizationText(q) },
  };
  return dueEmails(reg, Date.parse(`${today}T15:00:00Z`)).at(-1);   // el último es el que corresponde a ese momento
}

export const SAMPLES = [
  ['Confirmación: temporada completa', sample(0)],
  ...[1, 2, 3, 4].map((m) => [`Confirmación: ${m} ${m > 1 ? 'meses' : 'mes'}`, sample(m)]),
  ['Aviso de cobro', sample(3, { today: '2027-01-28' })],
  ['Pago recibido', sample(3, { paid: 1, today: '2027-02-11' })],
  ['Pago recibido: el último', sample(3, { paid: 2, today: '2027-03-11' })],
  ['Pago no completado', sample(3, { paid: 1, status: 'past_due', today: '2027-03-11' })],
  ['Fin de la inscripción', sample(3, { paid: 2, today: '2027-04-05' })],
  ['Recordatorio: no pagó', unpaidEmail({ id: `sample-unpaid-${Date.now()}`, parent_first_name: 'Jane', children: [{ firstName: 'Leo', lastName: 'Smith' }] }, Date.parse('2026-12-29T15:00:00Z'))],
];

async function main() {
  const [, , to, only] = process.argv;
  const list = only ? SAMPLES.slice(only - 1, only) : SAMPLES;
  if (!list.length) throw new Error(`El número va de 1 a ${SAMPLES.length}`);
  const { RESEND_API_KEY: apiKey, MAIL_FROM } = process.env;
  if (!/^\S+@\S+\.\S+$/.test(to || '')) throw new Error('Falta el mail: node --env-file=.env.local tools/email-samples.mjs mi@mail.com');
  if (!apiKey) throw new Error('Falta RESEND_API_KEY en .env.local');
  const mailer = createMailer({
    apiKey, test: true,
    from: MAIL_FROM?.trim() || `Port St. Lucie SC Soccer School <${PROGRAM.contactEmail}>`,
    siteUrl: 'https://soccer-school.portstluciesc.com',   // de acá se carga el escudo
  });
  for (const [name, mail] of list) {
    try {
      await mailer.send(to, mail);
      console.log(`Enviado: ${name}`);
    } catch (err) {
      console.error(`No salió: ${name} (${err.message})`);
      process.exitCode = 1;
    }
    await new Promise((r) => setTimeout(r, 700));   // Resend limita los envíos por segundo
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main().catch((err) => { console.error(err.message); process.exitCode = 1; });
