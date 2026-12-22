// POST /api/checkout/create — valida el alta, calcula el monto en el servidor y crea la orden de PayPal.
import { handleCreate } from '../../server/handlers.js';
import { withDeps, getDeps } from '../../server/deps.js';
import { preflight, json } from '../../server/http.js';

export const POST = withDeps(handleCreate);
export function OPTIONS(request) {
  try { return preflight(request, getDeps().config.allowedOrigins); } catch { return json(503, { ok: false }); }
}
