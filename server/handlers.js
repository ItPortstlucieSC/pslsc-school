/**
 * Lógica de los endpoints de pago de la Soccer School. Cada handler recibe un Request y devuelve un Response;
 * las dependencias (config, PayPal, base, reloj) se inyectan para poder testear sin red.
 *
 * Flujo:
 *   1. POST /api/checkout/create   valida el alta, calcula el monto EN EL SERVIDOR, guarda la inscripción
 *                                  (pending) y crea la orden de PayPal atada a ella (custom_id / invoice_id).
 *   2. El padre aprueba en los botones de PayPal (en la landing).
 *   3. POST /api/checkout/capture  cobra la orden y, si PayPal confirma COMPLETED con el monto y la moneda exactos,
 *                                  marca la inscripción como pagada (función SQL atómica e idempotente).
 *   4. POST /api/paypal/webhook    respaldo: si el navegador se cerró entre 2 y 3, el webhook firmado de PayPal
 *                                  completa la inscripción. También registra reembolsos y contracargos.
 *   5. GET  /api/cron/reconcile    respaldo del respaldo: revisa pendientes viejas contra PayPal.
 */

import { HttpError, json, errorResponse, corsHeaders, readJsonObject, readText, requireMethod, clientIp, safeEqual } from './http.js';
import { validateRegistration, ValidationError, isPayPalId } from './validate.js';
import { quote, valueToCents, CatalogError } from './catalog.js';
import { PayPalError, extractCapture } from './paypal.js';
import { log, errInfo, maskEmail } from './log.js';

const MAX_BODY = 16 * 1024;
const MAX_WEBHOOK_BODY = 256 * 1024;

// Límites por IP y por mail. Generosos para una familia real, cortos para un script.
const LIMITS = {
  createPerIp: [20, 10 * 60],
  createPerEmail: [6, 60 * 60],
  capturePerIp: [40, 10 * 60],
};

const GENERIC_PAYMENT_ERROR = 'We could not process the payment. You have not been charged. Please try again.';

async function enforceRateLimit(db, key, [limit, windowSec]) {
  let allowed = true;
  try {
    allowed = await db.rateLimit(key, limit, windowSec);
  } catch (err) {
    // Si el rate limit falla, se deja pasar (no se corta el cobro por esto) pero queda en los logs.
    log.warn('rate_limit_unavailable', errInfo(err));
    return;
  }
  if (allowed === false) throw new HttpError(429, 'RATE_LIMITED', 'Too many attempts. Please wait a few minutes and try again.');
}

async function verifyTurnstile(secret, token, ip, fetchImpl = fetch) {
  if (!token) return false;
  const body = new URLSearchParams({ secret, response: token, remoteip: ip });
  const res = await fetchImpl('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body });
  const data = await res.json().catch(() => null);
  return data?.success === true;
}

/* ------------------------------------------------------------------ 1. crear orden */

export async function handleCreate(request, deps) {
  const { config, db, paypal } = deps;
  let cors = {};
  try {
    requireMethod(request, 'POST');
    cors = corsHeaders(request, config.allowedOrigins);
    const ip = clientIp(request);
    await enforceRateLimit(db, `create:ip:${ip}`, LIMITS.createPerIp);

    const body = await readJsonObject(request, MAX_BODY);
    let reg;
    try {
      reg = validateRegistration(body, { catalog: deps.catalog, today: deps.today?.() });
    } catch (err) {
      if (err instanceof ValidationError) throw new HttpError(400, 'VALIDATION', err.message, { field: err.field });
      throw err;
    }
    await enforceRateLimit(db, `create:email:${reg.parent.email}`, LIMITS.createPerEmail);

    if (config.turnstileSecret) {
      const ok = await verifyTurnstile(config.turnstileSecret, reg.turnstileToken, ip, deps.fetchImpl);
      if (!ok) throw new HttpError(400, 'BOT_CHECK', 'Please complete the verification and try again.');
    }

    let price;
    try {
      price = quote(reg.product, reg.children.length, deps.catalog);
    } catch (err) {
      if (err instanceof CatalogError && err.message === 'not_open') throw new HttpError(503, 'NOT_OPEN', 'Registration is not open yet.');
      throw new HttpError(400, 'VALIDATION', 'This registration option is not available.');
    }

    const row = await db.insertRegistration({
      status: 'pending',
      product: reg.product,
      amount_cents: price.amountCents,
      currency: price.currency,
      parent_first_name: reg.parent.firstName,
      parent_last_name: reg.parent.lastName,
      parent_email: reg.parent.email,
      parent_phone: reg.parent.phone,
      zip: reg.zip,
      children: reg.children,
      consent: { ...reg.consent, at: new Date(deps.now()).toISOString(), ip },
      marketing: reg.marketing,
      utm: reg.utm,
      client_ip: ip,
      user_agent: (request.headers.get('user-agent') || '').slice(0, 300),
    });

    let order;
    try {
      order = await paypal.createOrder({
        registrationId: row.id, amountCents: price.amountCents, currency: price.currency, description: price.description,
      });
    } catch (err) {
      log.error('paypal_create_failed', { registrationId: row.id, ...errInfo(err) });
      await db.setStatus({ registrationId: row.id, from: ['pending'], to: 'failed', source: 'create', payload: { error: errInfo(err) } }).catch(() => {});
      throw new HttpError(502, 'PAYPAL_UNAVAILABLE', GENERIC_PAYMENT_ERROR);
    }
    if (!isPayPalId(order?.id)) {
      log.error('paypal_create_bad_response', { registrationId: row.id });
      throw new HttpError(502, 'PAYPAL_UNAVAILABLE', GENERIC_PAYMENT_ERROR);
    }
    const attached = await db.attachOrder(row.id, order.id);
    if (!attached) throw new HttpError(409, 'CONFLICT', GENERIC_PAYMENT_ERROR);

    log.info('checkout_created', { registrationId: row.id, orderId: order.id, amountCents: price.amountCents, email: maskEmail(reg.parent.email) });
    return json(200, { ok: true, orderId: order.id }, cors);
  } catch (err) {
    if (!(err instanceof HttpError)) log.error('create_failed', errInfo(err));
    return errorResponse(err, cors);
  }
}

/* ------------------------------------------------------------------ 2/4/5. cerrar el cobro (común) */

/**
 * Confirma un cobro con lo que dice PayPal (nunca con lo que dice el navegador): COMPLETED, misma moneda, mismo monto,
 * misma inscripción (custom_id). La función SQL school_mark_paid hace el resto de forma atómica e idempotente.
 * Devuelve 'paid' | 'already_paid' | 'processing' | 'mismatch' | 'failed'.
 */
export async function finalizeCapture(reg, capture, orderId, source, deps) {
  const { db } = deps;
  if (!capture) return 'processing';
  if (capture.status === 'PENDING') {
    log.warn('capture_pending', { registrationId: reg.id, captureId: capture.id, source });
    return 'processing';   // el webhook PAYMENT.CAPTURE.COMPLETED la cierra cuando PayPal la libere
  }
  if (capture.status === 'DECLINED' || capture.status === 'FAILED') {
    await db.setStatus({ registrationId: reg.id, from: ['pending'], to: 'failed', source, payload: { captureId: capture.id, status: capture.status } });
    return 'failed';
  }
  const cents = valueToCents(capture.value);
  const matches = capture.status === 'COMPLETED'
    && capture.currency === reg.currency
    && cents === reg.amount_cents
    && capture.customId === reg.id;
  if (!matches) {
    // Nunca debería pasar. Si pasa, se marca para revisión manual y no se da por pagado.
    log.error('capture_mismatch', { registrationId: reg.id, captureId: capture.id, status: capture.status, currency: capture.currency, cents, expected: reg.amount_cents, customIdOk: capture.customId === reg.id, source });
    await db.setStatus({ registrationId: reg.id, from: ['pending'], to: 'review', source, payload: { captureId: capture.id, capture } });
    return 'mismatch';
  }
  const out = await db.markPaid({
    registrationId: reg.id, orderId, captureId: capture.id, amountCents: cents, currency: capture.currency, source,
    payload: { captureId: capture.id, status: capture.status },
  });
  const result = out?.result;
  if (result === 'paid') log.info('registration_paid', { registrationId: reg.id, captureId: capture.id, source });
  if (result === 'paid' || result === 'already_paid') return result;
  log.error('mark_paid_rejected', { registrationId: reg.id, result, source });
  return 'mismatch';
}

/** Captura del lado del servidor, tolerante a "ya estaba capturada". */
async function captureAndFinalize(reg, orderId, source, deps) {
  const { paypal } = deps;
  let order;
  try {
    order = await paypal.captureOrder(orderId, `capture-${reg.id}`);
  } catch (err) {
    if (err instanceof PayPalError && err.paypalIssue === 'ORDER_ALREADY_CAPTURED') {
      order = await paypal.getOrder(orderId);
    } else {
      throw err;
    }
  }
  return finalizeCapture(reg, extractCapture(order), orderId, source, deps);
}

/* ------------------------------------------------------------------ 3. capturar (desde el navegador) */

export async function handleCapture(request, deps) {
  const { config, db } = deps;
  let cors = {};
  try {
    requireMethod(request, 'POST');
    cors = corsHeaders(request, config.allowedOrigins);
    await enforceRateLimit(db, `capture:ip:${clientIp(request)}`, LIMITS.capturePerIp);
    const body = await readJsonObject(request, 1024);
    const orderId = body.orderId;
    if (!isPayPalId(orderId) || Object.keys(body).length !== 1) throw new HttpError(400, 'VALIDATION', 'Invalid order.');

    const reg = await db.getByOrderId(orderId);
    if (!reg) throw new HttpError(404, 'NOT_FOUND', 'We could not find this payment. Please start again.');
    if (reg.status === 'paid') return json(200, { ok: true, status: 'paid', reference: reg.id }, cors);
    if (reg.status !== 'pending') throw new HttpError(409, 'NOT_PENDING', 'This payment can’t be completed. Please start again.');

    let result;
    try {
      result = await captureAndFinalize(reg, orderId, 'capture', deps);
    } catch (err) {
      if (err instanceof PayPalError && err.paypalIssue === 'INSTRUMENT_DECLINED') {
        // El SDK de PayPal reacciona a este código reabriendo el checkout para elegir otro medio de pago.
        throw new HttpError(402, 'INSTRUMENT_DECLINED', 'Your payment method was declined. Please try another one.');
      }
      log.error('paypal_capture_failed', { registrationId: reg.id, orderId, ...errInfo(err) });
      throw new HttpError(502, 'PAYPAL_UNAVAILABLE', 'We could not confirm the payment yet. If you were charged, you will get a confirmation email shortly.');
    }

    if (result === 'paid' || result === 'already_paid') return json(200, { ok: true, status: 'paid', reference: reg.id }, cors);
    if (result === 'processing') return json(202, { ok: true, status: 'processing', reference: reg.id }, cors);
    if (result === 'failed') throw new HttpError(402, 'PAYMENT_FAILED', GENERIC_PAYMENT_ERROR);
    throw new HttpError(409, 'REVIEW', 'We need to review this payment. Our team will contact you by email.');
  } catch (err) {
    if (!(err instanceof HttpError)) log.error('capture_failed', errInfo(err));
    return errorResponse(err, cors);
  }
}

/* ------------------------------------------------------------------ 4. webhook de PayPal */

export async function handleWebhook(request, deps) {
  const { db, paypal } = deps;
  try {
    requireMethod(request, 'POST');
    const raw = await readText(request, MAX_WEBHOOK_BODY);
    let event;
    try { event = JSON.parse(raw); } catch { throw new HttpError(400, 'INVALID_JSON', 'Invalid JSON.'); }
    if (!event || typeof event.id !== 'string' || typeof event.event_type !== 'string' || event.id.length > 100) {
      throw new HttpError(400, 'INVALID_EVENT', 'Invalid event.');
    }

    // 1) Firma: si PayPal no confirma que el evento es suyo, no se toca nada.
    let verified = false;
    try {
      verified = await paypal.verifyWebhook(request.headers, event);
    } catch (err) {
      log.error('webhook_verify_error', errInfo(err));
      throw new HttpError(503, 'VERIFY_UNAVAILABLE', 'Try again later.');   // PayPal reintenta
    }
    if (!verified) {
      log.warn('webhook_bad_signature', { eventId: event.id.slice(0, 64), type: event.event_type.slice(0, 64) });
      throw new HttpError(400, 'BAD_SIGNATURE', 'Invalid signature.');
    }

    // 2) Idempotencia: cada evento se procesa una sola vez hasta el final.
    const state = await db.webhookBegin(event.id, event.event_type);
    if (state === 'done') return json(200, { ok: true, duplicate: true });

    await processWebhookEvent(event, deps);
    await db.webhookDone(event.id);
    return json(200, { ok: true });
  } catch (err) {
    if (!(err instanceof HttpError)) log.error('webhook_failed', errInfo(err));
    // 5xx => PayPal reintenta más tarde (el procesamiento es idempotente).
    return errorResponse(err);
  }
}

async function processWebhookEvent(event, deps) {
  const { db } = deps;
  const r = event.resource || {};
  switch (event.event_type) {
    case 'CHECKOUT.ORDER.APPROVED': {
      // El padre aprobó pero el navegador no llegó a capturar: se captura desde acá.
      if (!isPayPalId(r.id)) return;
      const reg = await db.getByOrderId(r.id);
      if (!reg || reg.status !== 'pending') return;
      await captureAndFinalize(reg, r.id, 'webhook', deps);
      return;
    }
    case 'PAYMENT.CAPTURE.COMPLETED':
    case 'PAYMENT.CAPTURE.PENDING':
    case 'PAYMENT.CAPTURE.DENIED':
    case 'PAYMENT.CAPTURE.DECLINED': {
      const orderId = r.supplementary_data?.related_ids?.order_id;
      if (!isPayPalId(orderId)) return;
      const reg = await db.getByOrderId(orderId);
      if (!reg) { log.warn('webhook_unknown_order', { orderId, type: event.event_type }); return; }
      if (reg.status !== 'pending') return;
      await finalizeCapture(reg, {
        id: r.id, status: r.status, currency: r.amount?.currency_code, value: r.amount?.value, customId: r.custom_id || null,
      }, orderId, 'webhook', deps);
      return;
    }
    case 'PAYMENT.CAPTURE.REFUNDED':
    case 'PAYMENT.CAPTURE.REVERSED': {
      // En REFUNDED el recurso es el reembolso: la captura está en el link "up". En REVERSED es la captura.
      const captureId = event.event_type === 'PAYMENT.CAPTURE.REVERSED'
        ? r.id
        : (r.links || []).find((l) => l.rel === 'up')?.href?.split('/').pop();
      if (!isPayPalId(captureId)) return;
      const reg = await db.getByCaptureId(captureId);
      if (!reg) return;
      const to = event.event_type === 'PAYMENT.CAPTURE.REVERSED' ? 'reversed' : 'refunded';
      await db.setStatus({ registrationId: reg.id, from: ['paid'], to, source: 'webhook', payload: { eventId: event.id, refundId: r.id } });
      log.warn(`registration_${to}`, { registrationId: reg.id, captureId });
      return;
    }
    default:
      return;   // otros eventos: se aceptan y se ignoran
  }
}

/* ------------------------------------------------------------------ 5. conciliación (cron) */

export async function handleReconcile(request, deps) {
  const { config, db, paypal } = deps;
  try {
    if (!config.cronSecret) throw new HttpError(503, 'NOT_CONFIGURED', 'Not configured.');
    const auth = request.headers.get('authorization') || '';
    if (!safeEqual(auth, `Bearer ${config.cronSecret}`)) throw new HttpError(401, 'UNAUTHORIZED', 'Unauthorized.');

    const nowMs = deps.now();
    const stale = await db.listStalePending(new Date(nowMs - 15 * 60_000).toISOString(), 50);
    const summary = { checked: 0, paid: 0, expired: 0, processing: 0, errors: 0 };
    for (const reg of stale) {
      summary.checked += 1;
      try {
        const order = await paypal.getOrder(reg.paypal_order_id);
        if (order.status === 'COMPLETED') {
          const res = await finalizeCapture(reg, extractCapture(order), reg.paypal_order_id, 'reconcile', deps);
          if (res === 'paid') summary.paid += 1; else if (res === 'processing') summary.processing += 1;
        } else if (order.status === 'APPROVED') {
          const res = await captureAndFinalize(reg, reg.paypal_order_id, 'reconcile', deps);
          if (res === 'paid') summary.paid += 1;
        } else if (order.status === 'VOIDED' || nowMs - Date.parse(reg.created_at) > 3 * 3600_000) {
          // Nunca aprobada: se da por vencida (no se cobró nada).
          const out = await db.setStatus({ registrationId: reg.id, from: ['pending'], to: 'expired', source: 'reconcile', payload: { orderStatus: order.status } });
          if (out?.result === 'updated') summary.expired += 1;
        }
      } catch (err) {
        if (err instanceof PayPalError && err.status === 404) {
          await db.setStatus({ registrationId: reg.id, from: ['pending'], to: 'expired', source: 'reconcile', payload: { orderStatus: 'NOT_FOUND' } });
          summary.expired += 1;
        } else {
          summary.errors += 1;
          log.error('reconcile_item_failed', { registrationId: reg.id, ...errInfo(err) });
        }
      }
    }
    // Inscripciones a las que PayPal nunca les creó orden.
    for (const reg of await db.listOrphans(new Date(nowMs - 60 * 60_000).toISOString(), 50)) {
      const out = await db.setStatus({ registrationId: reg.id, from: ['pending'], to: 'expired', source: 'reconcile', payload: { reason: 'no_order' } });
      if (out?.result === 'updated') summary.expired += 1;
    }
    log.info('reconcile_done', summary);
    return json(200, { ok: true, ...summary });
  } catch (err) {
    if (!(err instanceof HttpError)) log.error('reconcile_failed', errInfo(err));
    return errorResponse(err);
  }
}
