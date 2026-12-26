// POST /api/checkout/create — calcula el monto en el servidor y crea la orden o la suscripción de PayPal.
import { handleCreate } from '../../server/handlers.js';
import { publicEndpoint } from '../../server/deps.js';

const endpoint = publicEndpoint(handleCreate);
export const POST = endpoint.POST;
export const OPTIONS = endpoint.OPTIONS;
