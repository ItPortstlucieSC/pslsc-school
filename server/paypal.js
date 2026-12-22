/**
 * Cliente mínimo de PayPal REST (Orders v2 + verificación de webhooks), sin dependencias.
 *
 * - Token OAuth cacheado por instancia (se renueva 60 s antes de vencer, y una vez más si PayPal responde 401).
 * - Toda operación que crea o cobra manda `PayPal-Request-Id` (idempotencia): si la red se corta y se reintenta,
 *   PayPal devuelve el mismo resultado en vez de crear otra orden o cobrar dos veces.
 * - Reintentos con backoff solo en errores de red/5xx y solo en llamadas idempotentes (GET o con Request-Id).
 * - Timeout en cada llamada: una función de Vercel nunca queda colgada esperando a PayPal.
 * - Las URLs se arman con IDs validados (isPayPalId): nada del usuario entra crudo en una URL (EXPRESS-SSRF-001).
 */

import { centsToValue } from './catalog.js';
import { isPayPalId } from './validate.js';

export class PayPalError extends Error {
  constructor(message, { status, issue, debugId, details } = {}) {
    super(message);
    this.name = 'PayPalError';
    this.status = status;
    this.paypalIssue = issue;
    this.debugId = debugId;
    this.details = details;
  }
}

const TIMEOUT_MS = 10_000;
const RETRIES = 2;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createPayPal({ baseUrl, clientId, clientSecret, webhookId, fetchImpl = fetch, now = Date.now, backoffMs = 400 }) {
  let token = null;
  let tokenExp = 0;

  async function timedFetch(url, init) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    try {
      return await fetchImpl(url, { ...init, signal: ctl.signal });
    } finally {
      clearTimeout(t);
    }
  }

  async function accessToken(force = false) {
    if (!force && token && now() < tokenExp - 60_000) return token;
    const res = await timedFetch(`${baseUrl}/v1/oauth2/token`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: 'grant_type=client_credentials',
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.access_token) throw new PayPalError('No se pudo obtener el token de PayPal', { status: res.status });
    token = data.access_token;
    tokenExp = now() + (Number(data.expires_in) || 300) * 1000;
    return token;
  }

  /**
   * @param {'GET'|'POST'} method
   * @param {string} path  ya armado con IDs validados
   * @param {{ body?: object, requestId?: string }} opts
   */
  async function call(method, path, { body, requestId } = {}) {
    const idempotent = method === 'GET' || Boolean(requestId);
    let refreshed = false;
    for (let attempt = 0; ; attempt += 1) {
      let res;
      try {
        const headers = {
          Authorization: `Bearer ${await accessToken()}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Prefer: 'return=representation',
        };
        if (requestId) headers['PayPal-Request-Id'] = requestId;
        res = await timedFetch(`${baseUrl}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
      } catch (err) {
        if (err instanceof PayPalError) throw err;
        if (idempotent && attempt < RETRIES) { await sleep(backoffMs * 2 ** attempt); continue; }
        throw new PayPalError('PayPal no respondió', { status: 0 });
      }
      if (res.status === 401 && !refreshed) { refreshed = true; await accessToken(true); attempt -= 1; continue; }
      if (res.status >= 500 && idempotent && attempt < RETRIES) { await sleep(backoffMs * 2 ** attempt); continue; }
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        const issue = data?.details?.[0]?.issue || data?.name;
        throw new PayPalError(`PayPal respondió ${res.status}`, {
          status: res.status, issue, debugId: data?.debug_id || res.headers.get('paypal-debug-id'), details: data?.details,
        });
      }
      return data;
    }
  }

  return {
    /** Crea la orden con el monto que calculó el servidor. custom_id e invoice_id atan la orden a la inscripción. */
    createOrder({ registrationId, amountCents, currency, description }) {
      return call('POST', '/v2/checkout/orders', {
        requestId: `create-${registrationId}`,
        body: {
          intent: 'CAPTURE',
          purchase_units: [{
            reference_id: 'pslsc-school',
            custom_id: registrationId,
            // invoice_id único por cuenta de PayPal: PayPal rechaza un segundo cobro con el mismo invoice_id.
            invoice_id: `SCHOOL-${registrationId}`,
            description,
            amount: { currency_code: currency, value: centsToValue(amountCents) },
          }],
          application_context: {
            brand_name: 'Port St. Lucie SC',
            shipping_preference: 'NO_SHIPPING',
            user_action: 'PAY_NOW',
          },
        },
      });
    },

    captureOrder(orderId, requestId) {
      if (!isPayPalId(orderId)) throw new PayPalError('Order ID inválido', { status: 400 });
      return call('POST', `/v2/checkout/orders/${orderId}/capture`, { requestId, body: {} });
    },

    getOrder(orderId) {
      if (!isPayPalId(orderId)) throw new PayPalError('Order ID inválido', { status: 400 });
      return call('GET', `/v2/checkout/orders/${orderId}`);
    },

    /** Verifica la firma del webhook con la API de PayPal. Devuelve true solo si PayPal dice SUCCESS. */
    async verifyWebhook(headers, event) {
      const h = (k) => headers.get(k) || '';
      const certUrl = h('paypal-cert-url');
      // Defensa extra: el certificado tiene que venir de un dominio de PayPal.
      let certOk = false;
      try { const u = new URL(certUrl); certOk = u.protocol === 'https:' && /(^|\.)paypal\.com$/.test(u.hostname); } catch { certOk = false; }
      if (!certOk || !h('paypal-transmission-id') || !h('paypal-transmission-sig') || !h('paypal-transmission-time')) return false;
      const data = await call('POST', '/v1/notifications/verify-webhook-signature', {
        body: {
          auth_algo: h('paypal-auth-algo'),
          cert_url: certUrl,
          transmission_id: h('paypal-transmission-id'),
          transmission_sig: h('paypal-transmission-sig'),
          transmission_time: h('paypal-transmission-time'),
          webhook_id: webhookId,
          webhook_event: event,
        },
      });
      return data?.verification_status === 'SUCCESS';
    },
  };
}

/** Saca la captura de una orden (respuesta de capture o GET order). */
export function extractCapture(order) {
  const pu = order?.purchase_units?.[0];
  const cap = pu?.payments?.captures?.[0];
  if (!cap) return null;
  return {
    id: cap.id,
    status: cap.status,
    currency: cap.amount?.currency_code,
    value: cap.amount?.value,
    customId: cap.custom_id || pu?.custom_id || null,
  };
}
