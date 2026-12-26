// GET /api/checkout/config — client ID público de PayPal y entorno (sandbox / live).
import { handleConfig } from '../../server/handlers.js';
import { withDeps } from '../../server/deps.js';

export const GET = withDeps(handleConfig);
