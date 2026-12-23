/**
 * Utilidades HTTP para las funciones de Vercel (handler web estándar: Request -> Response).
 * - Respuestas JSON sin caché y con cabeceras básicas de seguridad.
 * - Lectura del body con tope de tamaño y Content-Type obligatorio (EXPRESS-BODY-001).
 * - CORS por lista blanca exacta, sin credenciales (EXPRESS-CORS-001).
 * - Errores con mensaje público controlado: nunca se devuelve el error interno (EXPRESS-ERROR-001).
 */

export class HttpError extends Error {
  /** @param {number} status @param {string} code @param {string} publicMessage */
  constructor(status, code, publicMessage, extra = {}) {
    super(publicMessage);
    this.status = status;
    this.code = code;
    this.publicMessage = publicMessage;
    this.extra = extra;
  }
}

const BASE_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

export function json(status, body, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { ...BASE_HEADERS, ...headers } });
}

export function errorResponse(err, headers = {}) {
  if (err instanceof HttpError) {
    return json(err.status, { ok: false, code: err.code, message: err.publicMessage, ...err.extra }, headers);
  }
  return json(500, { ok: false, code: 'INTERNAL', message: 'Something went wrong. Please try again in a moment.' }, headers);
}

/**
 * CORS: el sitio y la API están en el mismo dominio, así que normalmente no hace falta. Igual se valida el Origin
 * cuando viene (los navegadores lo mandan en todo POST) para que otra web no pueda usar estos endpoints desde el
 * navegador de un visitante. Devuelve las cabeceras a sumar a la respuesta.
 */
export function corsHeaders(request, allowedOrigins) {
  const origin = request.headers.get('origin');
  if (!origin) return {};   // llamada servidor-a-servidor (webhook de PayPal, cron) o navegador same-origin viejo
  if (!allowedOrigins.includes(origin)) {
    throw new HttpError(403, 'ORIGIN_NOT_ALLOWED', 'This request is not allowed.');
  }
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };
}

export function preflight(request, allowedOrigins) {
  try {
    return new Response(null, { status: 204, headers: corsHeaders(request, allowedOrigins) });
  } catch (err) {
    return errorResponse(err);
  }
}

/** Lee el body como texto con tope de bytes (corta el stream si se pasa, sin cargarlo entero). */
export async function readText(request, maxBytes) {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new HttpError(413, 'PAYLOAD_TOO_LARGE', 'The request is too large.');
  }
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch { /* ya está cortado */ }
      throw new HttpError(413, 'PAYLOAD_TOO_LARGE', 'The request is too large.');
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks.map((c) => Buffer.from(c))));
}

/** Body JSON obligatorio: Content-Type application/json, tamaño acotado y objeto plano (no array, no null). */
export async function readJsonObject(request, maxBytes) {
  const ct = (request.headers.get('content-type') || '').toLowerCase();
  if (!ct.startsWith('application/json')) {
    throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'The request must be JSON.');
  }
  const text = await readText(request, maxBytes);
  let data;
  try { data = JSON.parse(text); } catch { throw new HttpError(400, 'INVALID_JSON', 'The request is not valid JSON.'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new HttpError(400, 'INVALID_BODY', 'The request body is not valid.');
  }
  return data;
}

export function requireMethod(request, method) {
  if (request.method !== method) {
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.', {});
  }
}

/**
 * IP del cliente. En Vercel `x-real-ip` la pone la plataforma (no el cliente); `x-forwarded-for` se usa solo como
 * respaldo y tomando el primer valor. Se usa para rate limiting, nunca para autorizar.
 */
export function clientIp(request) {
  const real = (request.headers.get('x-real-ip') || '').trim();
  if (real) return real.slice(0, 64);
  const fwd = (request.headers.get('x-forwarded-for') || '').split(',')[0].trim();
  return (fwd || 'unknown').slice(0, 64);
}

/** Comparación en tiempo constante para secretos (cron). */
export function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ba.length; i += 1) diff |= ba[i] ^ bb[i];
  return diff === 0;
}
