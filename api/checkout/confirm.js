// POST /api/checkout/confirm — le pregunta a PayPal si cobró y devuelve el estado de la inscripción.
import { handleConfirm } from '../../server/handlers.js';
import { publicEndpoint } from '../../server/deps.js';

const endpoint = publicEndpoint(handleConfirm);
export const POST = endpoint.POST;
export const OPTIONS = endpoint.OPTIONS;
