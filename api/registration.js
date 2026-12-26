// POST /api/registration — valida y guarda el formulario, y lo manda a ActiveCampaign.
import { handleRegistration } from '../server/handlers.js';
import { publicEndpoint } from '../server/deps.js';

const endpoint = publicEndpoint(handleRegistration);
export const POST = endpoint.POST;
export const OPTIONS = endpoint.OPTIONS;
