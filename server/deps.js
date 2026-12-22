/**
 * Arma las dependencias reales a partir de las variables de entorno (una vez por instancia de la función).
 * Si la configuración es inválida, cada endpoint responde 503 sin exponer el motivo (que queda en los logs).
 */

import { loadConfig, ConfigError } from './config.js';
import { createPayPal } from './paypal.js';
import { createDb } from './db.js';
import { CATALOG } from './catalog.js';
import { json } from './http.js';
import { log } from './log.js';

let cached = null;

export function getDeps() {
  if (cached) return cached;
  const config = loadConfig();
  cached = {
    config,
    catalog: CATALOG,
    paypal: createPayPal(config.paypal),
    db: createDb(config.supabase),
    now: () => Date.now(),
    today: () => new Date().toISOString().slice(0, 10),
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
