/**
 * Configuración del servidor de pagos. Falla cerrado: si falta una variable o tiene un valor inválido, la función
 * NO arranca con un default inseguro (skill insecure-defaults). Los secretos viven solo en las variables de entorno de
 * Vercel (y en .env.local para desarrollo, que está en .gitignore): este repo es público.
 */

import { PROGRAM } from '../pricing.js';

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

const PAYPAL_BASE = {
  sandbox: 'https://api-m.sandbox.paypal.com',
  live: 'https://api-m.paypal.com',
};

function required(env, key) {
  const v = typeof env[key] === 'string' ? env[key].trim() : '';
  if (!v) throw new ConfigError(`Falta la variable de entorno ${key}`);
  return v;
}

function parseOrigins(raw) {
  const list = raw.split(',').map((s) => s.trim()).filter(Boolean);
  for (const o of list) {
    let u;
    try { u = new URL(o); } catch { throw new ConfigError(`ALLOWED_ORIGINS tiene un origen inválido: ${o}`); }
    // Solo orígenes exactos (sin path) y https, salvo localhost para desarrollo.
    const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
    if (u.origin !== o || (u.protocol !== 'https:' && !local)) {
      throw new ConfigError(`ALLOWED_ORIGINS debe tener orígenes exactos https (sin barra final): ${o}`);
    }
  }
  if (!list.length) throw new ConfigError('ALLOWED_ORIGINS está vacío');
  return list;
}

/** Lee y valida la configuración. `env` se inyecta en los tests. */
export function loadConfig(env = process.env) {
  const paypalEnv = required(env, 'PAYPAL_ENV');
  if (!(paypalEnv in PAYPAL_BASE)) throw new ConfigError('PAYPAL_ENV tiene que ser "sandbox" o "live"');

  const supabaseUrl = required(env, 'SUPABASE_URL');
  if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(supabaseUrl)) {
    throw new ConfigError('SUPABASE_URL tiene que ser https://<proyecto>.supabase.co (sin barra final)');
  }

  // Las previews de Vercel son para probar: nunca cobran de verdad.
  if (env.VERCEL_ENV === 'preview' && paypalEnv === 'live') throw new ConfigError('PAYPAL_ENV=live no se permite en Preview');
  const origins = parseOrigins(required(env, 'ALLOWED_ORIGINS'));
  if (env.VERCEL_ENV === 'preview') {
    for (const host of [env.VERCEL_URL, env.VERCEL_BRANCH_URL]) if (host) origins.push(...parseOrigins(`https://${host}`));
  }

  // ActiveCampaign: opcional para cobrar, pero van las dos variables o ninguna.
  const acUrl = (env.AC_API_URL || '').trim().replace(/\/+$/, '');
  const acKey = (env.AC_API_KEY || '').trim();
  if (Boolean(acUrl) !== Boolean(acKey)) throw new ConfigError('Faltan AC_API_URL o AC_API_KEY (van las dos)');
  if (acUrl && !/^https:\/\/[a-z0-9-]+\.api-us1\.com$/.test(acUrl)) throw new ConfigError('AC_API_URL tiene que ser https://<cuenta>.api-us1.com');

  // Opcional: link de WhatsApp para los padres. Se muestra solo después de pagar, por eso no va en el código (repo público).
  const whatsappUrl = (env.WHATSAPP_URL || '').trim() || null;
  if (whatsappUrl && !/^https:\/\/(chat\.whatsapp\.com|wa\.me)\/[\w?=&%.+-]+$/.test(whatsappUrl)) throw new ConfigError('WHATSAPP_URL tiene que ser un link de chat.whatsapp.com o wa.me');

  // Correo con la copia de la autorización de cobros. Es obligatorio por ley, así que en live no se arranca sin él.
  const resendKey = (env.RESEND_API_KEY || '').trim();
  if (!resendKey && paypalEnv === 'live') throw new ConfigError('Falta RESEND_API_KEY: sin el correo de autorización no se puede cobrar mes a mes');
  const mailFrom = (env.MAIL_FROM || '').trim() || 'Port St. Lucie SC Soccer School <contact@portstluciesc.com>';

  return Object.freeze({
    mailer: resendKey ? Object.freeze({ apiKey: resendKey, from: mailFrom, test: paypalEnv !== 'live', siteUrl: env.VERCEL_ENV === 'preview' ? origins.at(-1) : origins[0] }) : null,
    whatsappUrl,
    activeCampaign: acUrl ? Object.freeze({ url: acUrl, apiKey: acKey, test: paypalEnv !== 'live' }) : null,
    paypal: Object.freeze({
      env: paypalEnv,
      baseUrl: PAYPAL_BASE[paypalEnv],
      clientId: required(env, 'PAYPAL_CLIENT_ID'),
      clientSecret: required(env, 'PAYPAL_CLIENT_SECRET'),
      webhookId: required(env, 'PAYPAL_WEBHOOK_ID'),
    }),
    supabase: Object.freeze({
      url: supabaseUrl,
      serviceKey: required(env, 'SUPABASE_SERVICE_ROLE_KEY'),
      // La base es una sola: las pruebas llevan otro nombre de programa y no se mezclan con las inscripciones reales.
      program: paypalEnv === 'live' ? PROGRAM.id : `${PROGRAM.id}-test`,
    }),
    allowedOrigins: Object.freeze([...new Set(origins)]),
    // Opcionales: sin CRON_SECRET el endpoint de conciliación responde 503 (nunca queda abierto).
    cronSecret: (env.CRON_SECRET || '').trim() || null,
  });
}
