/**
 * Arma las dependencias reales a partir de las variables de entorno (una vez por instancia de la función).
 * Si la configuración es inválida, cada endpoint responde 503 sin exponer el motivo (que queda en los logs).
 */

import { loadConfig, ConfigError } from './config.js';
import { createPayPal } from './paypal.js';
import { createDb } from './db.js';
import { createActiveCampaign } from './activecampaign.js';
import { createMailer } from './mailer.js';
import { json, preflight } from './http.js';
import { log } from './log.js';

let cached = null;

/** Tareas que pueden terminar después de responder. Usa waitUntil de Vercel; fuera de Vercel, espera. */
function background(promise) {
  const ctx = globalThis[Symbol.for('@vercel/request-context')]?.get?.();
  if (!ctx?.waitUntil) return promise;
  ctx.waitUntil(promise);
  return undefined;
}

export function getDeps() {
  if (cached) return cached;
  const config = loadConfig();
  cached = {
    config,
    paypal: createPayPal(config.paypal),
    db: createDb(config.supabase),
    activeCampaign: config.activeCampaign && createActiveCampaign({
      ...config.activeCampaign, onMissing: (fields) => log.warn('ac_fields_missing', { fields }),
    }),
    mailer: config.mailer && createMailer(config.mailer),
    now: () => Date.now(),
    background,
  };
  return cached;
}

/** Envuelve un handler: resuelve dependencias y convierte un error de configuración en 503. */
export function withDeps(handler) {
  return async (request) => {
    let deps;
    try {
      deps = getDeps();
    } catch (err) {
      log.error('config_invalid', { message: err instanceof ConfigError ? err.message : 'unknown' });
      return json(503, { ok: false, code: 'NOT_CONFIGURED', message: 'Payments are not available right now.' });
    }
    return handler(request, deps);
  };
}

/** Exporta POST + OPTIONS de un endpoint público. */
export function publicEndpoint(handler) {
  return {
    POST: withDeps(handler),
    OPTIONS: withDeps((request, { config }) => preflight(request, config.allowedOrigins)),
  };
}
