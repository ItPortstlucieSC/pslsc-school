// POST /api/paypal/webhook — eventos firmados de PayPal (respaldo de la captura, reembolsos y contracargos).
import { handleWebhook } from '../../server/handlers.js';
import { withDeps } from '../../server/deps.js';

export const POST = withDeps(handleWebhook);
