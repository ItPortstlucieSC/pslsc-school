// Manda a un mail todas las variantes del correo de confirmación, con datos de ejemplo.
// Uso: node --env-file=.env.local tools/email-samples.mjs mi@mail.com   (necesita RESEND_API_KEY)
import { quote, authorizationText, PROGRAM } from '../pricing.js';
import { createMailer } from '../server/mailer.js';

const to = process.argv[2];
const { RESEND_API_KEY: apiKey, MAIL_FROM } = process.env;
if (!/^\S+@\S+\.\S+$/.test(to || '')) { console.error('Falta el mail: node --env-file=.env.local tools/email-samples.mjs mi@mail.com'); process.exit(1); }
if (!apiKey) { console.error('Falta RESEND_API_KEY en .env.local'); process.exit(1); }

const mailer = createMailer({
  apiKey, test: true,
  from: MAIL_FROM?.trim() || `Port St. Lucie SC Soccer School <${PROGRAM.contactEmail}>`,
  siteUrl: 'https://pslsc-school-git-vivenu-portstluciesc.vercel.app',   // de acá se carga el escudo
});
const VARIANTS = [
  ['Temporada completa', 'full', 1, 1], ['1 mes', 'month', 1, 1], ['2 meses', 'month', 2, 1], ['3 meses', 'month', 3, 1],
  ['4 meses', 'month', 4, 1], ['Temporada completa, dos chicos', 'full', 1, 2], ['3 meses, dos chicos', 'month', 3, 2],
];
for (const [name, plan, months, children] of VARIANTS) {
  const q = quote(plan, children, PROGRAM.opensOn, { months });
  const reg = { id: `sample-${plan}-${months}-${children}-${Date.now()}`, parent_first_name: 'Jane', parent_email: to, consent: { quote: q, payment: authorizationText(q) } };
  try {
    await mailer.sendAuthorization(reg);
    console.log(`Enviado: ${name}`);
  } catch (err) {
    console.error(`No salió: ${name} (${err.message})`);
    process.exitCode = 1;
  }
  await new Promise((r) => setTimeout(r, 700));   // Resend limita los envíos por segundo
}
