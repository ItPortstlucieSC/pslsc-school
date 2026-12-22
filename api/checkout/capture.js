// POST /api/checkout/capture — cobra la orden aprobada y confirma la inscripción con lo que responde PayPal.
import { handleCapture } from '../../server/handlers.js';
import { withDeps, getDeps } from '../../server/deps.js';
import { preflight, json } from '../../server/http.js';

export const POST = withDeps(handleCapture);
export function OPTIONS(request) {
  try { return preflight(request, getDeps().config.allowedOrigins); } catch { return json(503, { ok: false }); }
}
