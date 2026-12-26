// Crea en ActiveCampaign los campos de la Soccer School que falten. Se puede correr más de una vez.
// Uso: node --env-file=.env.local tools/ac-setup.mjs   (necesita AC_API_URL y AC_API_KEY)
import { createActiveCampaign, AC_FIELDS } from '../server/activecampaign.js';

const { AC_API_URL: url, AC_API_KEY: apiKey } = process.env;
if (!url || !apiKey) { console.error('Faltan AC_API_URL o AC_API_KEY en .env.local'); process.exit(1); }
const created = await createActiveCampaign({ url: url.replace(/\/+$/, ''), apiKey }).ensureFields();
console.log(created.length ? `Creados: ${created.join(', ')}` : `Ya estaban los ${AC_FIELDS.length} campos.`);
