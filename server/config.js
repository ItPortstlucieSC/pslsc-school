/**
 * Configuración del servidor de pagos. Falla cerrado: si falta una variable o tiene un valor inválido, la función
 * NO arranca con un default inseguro (skill insecure-defaults). Los secretos viven solo en las variables de entorno de
 * Vercel (y en .env.local para desarrollo, que está en .gitignore): este repo es público.
 */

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

  return Object.freeze({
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
    }),
    allowedOrigins: Object.freeze(parseOrigins(required(env, 'ALLOWED_ORIGINS'))),
    // Opcionales: sin CRON_SECRET el endpoint de conciliación responde 503 (nunca queda abierto).
    cronSecret: (env.CRON_SECRET || '').trim() || null,
    // Opcional: si está, el alta exige un token válido de Cloudflare Turnstile.
    turnstileSecret: (env.TURNSTILE_SECRET || '').trim() || null,
  });
}
