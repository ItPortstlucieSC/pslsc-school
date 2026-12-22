// GET /api/cron/reconcile — Vercel Cron (Authorization: Bearer CRON_SECRET). Revisa pendientes viejas contra PayPal.
import { handleReconcile } from '../../server/handlers.js';
import { withDeps } from '../../server/deps.js';

export const GET = withDeps(handleReconcile);
