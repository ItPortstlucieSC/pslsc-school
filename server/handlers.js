/**
 * Lógica de los endpoints de la Soccer School. Cada handler recibe un Request y devuelve un Response; las dependencias
 * (config, PayPal, base, ActiveCampaign, reloj) se inyectan para poder testear sin red.
 *
 * Flujo:
 *   1. POST /api/registration       valida el formulario, lo guarda (pending) y lo manda a ActiveCampaign.
 *   2. POST /api/checkout/create    calcula el monto EN EL SERVIDOR y crea en PayPal la orden (pago único) o la
 *                                   suscripción finita (mensual de 2 meses o más: el primero hoy, el resto automático).
 *   3. El padre paga en la ventana de PayPal, sin salir de la página.
 *   4. POST /api/checkout/confirm   el servidor le pregunta a PayPal si cobró. Es la ÚNICA forma de que la página diga
 *                                   "confirmado". Se puede llamar las veces que haga falta.
 *   5. POST /api/paypal/webhook     PayPal avisa por su cuenta: cubre al padre que cerró la página, las cuotas
 *                                   siguientes, los rechazos y los reembolsos.
 *   6. GET  /api/cron/reconcile     una vez por día revisa contra PayPal lo que haya quedado a medias.
 * Los pasos 4, 5 y 6 usan la misma función, settle().
 */

import { randomUUID } from 'node:crypto';
import { HttpError, json, errorResponse, corsHeaders, readJsonObject, readText, requireMethod, clientIp, safeEqual } from './http.js';
import { validateRegistration, validateCheckout, ValidationError, childKey, ageOn, isUuid, isPayPalId, isSubscriptionId } from './validate.js';
import { legalRecord } from './legal.js';
import { PROGRAM, quote, isOpen, authorizationText, floridaDate, termCovered, longDate } from '../pricing.js';
import { valueToCents } from './money.js';
import { PayPalError, extractCapture } from './paypal.js';
import { log, errInfo, maskEmail } from './log.js';
import { syncKey } from './db.js';
import { dueEmails, unpaidEmail, UNPAID_HOURS, UNPAID_DAYS } from './emails.js';

const MAX_BODY = 16 * 1024;
const MAX_WEBHOOK_BODY = 256 * 1024;
const HOUR = 3600_000;
// La función se corta a los 60 s (vercel.json): los correos frenan a los 20 s, y la revisión contra PayPal a los 40.
const EMAILS_MS = 20_000;
const RECONCILE_MS = 40_000;
const UNPAID_MS = 48_000;

// Límites por IP y por mail. Generosos para una familia real, cortos para un script.
const LIMITS = {
  formPerIp: [20, 10 * 60],
  formPerEmail: [8, 60 * 60],
  createPerIp: [30, 10 * 60],
  confirmPerIp: [120, 10 * 60],   // la página consulta cada pocos segundos mientras PayPal procesa
};

const ENROLLED = ['active', 'paid', 'past_due'];
const PAYPAL_DOWN = 'We could not start the payment. You have not been charged. Please try again.';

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

function asHttpError(err) {
  return err instanceof ValidationError ? new HttpError(400, 'VALIDATION', err.message, { field: err.field }) : err;
}

/** Corre un handler público: método, origen, rate limit por IP y errores controlados. */
async function publicPost(request, deps, name, limit, fn) {
  let cors = {};
  try {
    requireMethod(request, 'POST');
    cors = corsHeaders(request, deps.config.allowedOrigins);
    const ip = clientIp(request);
    await enforceRateLimit(deps.db, `${name}:ip:${ip}`, limit);
    const [status, body] = await fn(ip);
    return json(status, { ok: true, ...body }, cors);
  } catch (e) {
    const err = asHttpError(e);
    if (!(err instanceof HttpError)) log.error(`${name}_failed`, errInfo(err));
    return errorResponse(err, cors);
  }
}

/** Hasta qué día tiene lugar una inscripción mensual. */
const monthEnds = (reg) => termCovered(reg.installment_count + 1).to;

/** El chico que ya tiene lugar, con su inscripción. Cuando se le terminan los meses, puede volver a inscribirse. */
async function findEnrolled(db, email, children, today) {
  const taken = new Map();
  for (const r of await db.listEnrolled(email)) {
    if (r.plan === 'month' && monthEnds(r) < today) continue;
    for (const c of r.children) taken.set(childKey(c), r);
  }
  const child = children.find((c) => taken.has(childKey(c)));
  return child ? { child, reg: taken.get(childKey(child)) } : null;
}

/** Un chico que ya tiene lugar no se vuelve a inscribir ni a cobrar. */
async function rejectIfEnrolled(db, email, children, today) {
  const dup = await findEnrolled(db, email, children, today);
  if (dup?.reg.plan === 'month') throw new HttpError(409, 'ALREADY_ENROLLED', `${dup.child.firstName} is already enrolled until ${longDate(monthEnds(dup.reg))}. You can register again after that date.`);
  if (dup) throw new HttpError(409, 'ALREADY_ENROLLED', `${dup.child.firstName} is already enrolled with this email, so there is nothing else to pay. Check your inbox for the confirmation.`);
}

/** Por chico: ¿ya tiene la camiseta de una inscripción anterior? No se le vuelve a cobrar. */
async function ownsJersey(db, email, children) {
  const owners = new Set((await db.listJerseyOwners(email)).map(childKey));
  return children.map((c) => owners.has(childKey(c)));
}

/** Pone al día a ActiveCampaign y manda los correos que falten. Nunca lanza: lo que falla lo reintenta el cron. */
function notify(registrationId, deps) {
  const run = (async () => {
    try {
      const reg = await deps.db.getById(registrationId);
      if (reg) await Promise.all([deps.activeCampaign && runSync(reg, deps), deps.mailer && sendEmails([reg], deps)]);
    } catch (err) {
      log.error('notify_failed', { registrationId, ...errInfo(err) });
    }
  })();
  // En Vercel sigue corriendo después de responder: el padre no espera.
  return deps.background ? deps.background(run) : run;
}

/** `retry` (cron): lo manda aunque otro lo haya reservado, porque ese se cortó en el medio. */
async function runSync(reg, { db, activeCampaign }, { retry = false } = {}) {
  try {
    if (reg.ac_synced_status === syncKey(reg) || ['expired', 'failed'].includes(reg.status)) return;
    const others = (await db.listEnrolled(reg.parent_email)).filter((r) => r.id !== reg.id);
    // Un formulario nuevo sin pagar no pisa en AC a un padre que ya tiene chicos inscriptos.
    if (reg.status === 'pending' && others.length) return;
    if (!retry && !(await db.claimSync(reg.id, syncKey(reg)))) return;
    await activeCampaign.sync(reg, [...others.flatMap((r) => r.children), ...reg.children]);
    await db.setSynced(reg.id, syncKey(reg));
  } catch (err) {
    log.error('ac_sync_failed', { registrationId: reg.id, ...errInfo(err) });
  }
}

/** Manda los correos que les falten a estas inscripciones (ver dueEmails). Devuelve cuántos salieron. */
async function sendEmails(regs, { db, mailer, now }, deadline = Infinity) {
  const due = regs.flatMap((reg) => dueEmails(reg, now()).map((mail) => ({ reg, mail })));
  if (!due.length) return 0;
  const done = await db.sentEmails(due.map(({ mail }) => mail.key));
  let count = 0;
  for (const { reg, mail } of due) {
    if (done.has(mail.key)) continue;
    if (now() > deadline) break;
    try {
      await db.initSetting(mail.key, await mailer.send(reg.parent_email, mail));
      count += 1;
    } catch (err) {
      log.error('email_failed', { registrationId: reg.id, email: mail.key.split(':')[1], ...errInfo(err) });
    }
  }
  return count;
}

/** ¿Hay un pago aprobado o en proceso en PayPal que todavía no quedó registrado? */
async function hasPaymentInProgress(reg, { paypal }) {
  try {
    if (reg.paypal_order_id) {
      const order = await paypal.getOrder(reg.paypal_order_id);
      const capture = extractCapture(order);
      return capture ? !['DECLINED', 'FAILED'].includes(capture.status) : order.status === 'APPROVED';
    }
    if (reg.paypal_subscription_id) return !['APPROVAL_PENDING', 'CANCELLED', 'EXPIRED'].includes((await paypal.getSubscription(reg.paypal_subscription_id)).status);
    return false;
  } catch (err) {
    if (err instanceof PayPalError && err.status === 404) return false;
    throw err;
  }
}

/** Constancia en school_settings de que a ese mail ya se le mandó el recordatorio de esta temporada. */
const remindedKey = (email) => `email:unpaid:${PROGRAM.id}:${email}`;

/**
 * Manda el recordatorio una sola vez por temporada. A diferencia de los otros correos, se anota ANTES de mandarlo: ante la duda (se
 * cortó en el medio, dos corridas a la vez) es mejor que falte a que se repita. Solo se borra si Resend lo rechazó.
 */
async function sendOnce({ reg, mail }, { db, mailer, now }) {
  const key = remindedKey(reg.parent_email);
  const mark = `${new Date(now()).toISOString()} ${randomUUID()}`;
  if (await db.initSetting(key, mark) !== mark) return false;
  try {
    await mailer.send(reg.parent_email, mail);
    return true;
  } catch (err) {
    if (err.status >= 400 && err.status < 500) await db.removeSetting(key);
    throw err;
  }
}

/**
 * Recordatorio a los que completaron el formulario y no pagaron: uno solo por mail, aunque empiece de nuevo otro día, y nunca
 * si ese mail ya pagó alguna inscripción o tiene un pago en proceso.
 */
async function sendUnpaidReminders(deps, deadline) {
  const { db, now } = deps;
  const byEmail = new Map();
  for (const reg of await db.listUnpaid(new Date(now() - UNPAID_DAYS * 24 * HOUR).toISOString())) byEmail.set(reg.parent_email, [...(byEmail.get(reg.parent_email) || []), reg]);
  if (!byEmail.size) return 0;
  const paid = await db.listPaidEmails();
  const sent = await db.sentEmails([...byEmail.keys()].map(remindedKey));
  let count = 0;
  for (const [email, regs] of byEmail) {
    const mail = unpaidEmail(regs[0], now());   // la más nueva
    if (!mail || paid.has(email) || sent.has(remindedKey(email))) continue;
    if (now() - Date.parse(regs[0].created_at) < UNPAID_HOURS * HOUR) continue;
    if (now() > deadline) break;
    try {
      let busy = false;
      for (const reg of regs) busy ||= await hasPaymentInProgress(reg, deps);
      if (!busy && await sendOnce({ reg: regs[0], mail }, deps)) count += 1;
    } catch (err) {
      log.error('unpaid_failed', { registrationId: regs[0].id, ...errInfo(err) });   // si no se sabe si pagó, no se le escribe
    }
  }
  return count;
}

/* ------------------------------------------------------------------ 0. datos públicos para el SDK */

export function handleConfig(_request, { config }) {
  return json(200, { ok: true, env: config.paypal.env, clientId: config.paypal.clientId });
}

/* ------------------------------------------------------------------ 1. formulario */

export function handleRegistration(request, deps) {
  const { db } = deps;
  return publicPost(request, deps, 'form', LIMITS.formPerIp, async (ip) => {
    const today = floridaDate(deps.now());
    const form = validateRegistration(await readJsonObject(request, MAX_BODY), { today });
    await enforceRateLimit(db, `form:email:${form.parent.email}`, LIMITS.formPerEmail);
    if (!isOpen(today)) throw new HttpError(503, 'NOT_OPEN', 'Registration is not open right now.');
    await rejectIfEnrolled(db, form.parent.email, form.children, today);

    const at = new Date(deps.now()).toISOString();
    const { address, city, state, phone, email } = form.parent;
    const contact = { address, city, state, zip: form.zip, phone, email };
    const reg = await db.insertRegistration({
      parent_first_name: form.parent.firstName,
      parent_last_name: form.parent.lastName,
      parent_email: form.parent.email,
      parent_phone: form.parent.phone,
      zip: form.zip,
      children: form.children,
      consent: {
        ...form.consent, at, ip,
        // Una firma electrónica por chico: la casilla firma el deslinde para cada uno de los que figuran acá.
        waiver: {
          ...await legalRecord(db, 'waiver'), signedAt: at, ip, method: 'checkbox', session: `${PROGRAM.label}, ${PROGRAM.season}`,
          guardian: { name: `${form.parent.firstName} ${form.parent.lastName}`, relationship: form.parent.relationship, ...contact },
          participants: form.children.map((c) => ({ name: `${c.firstName} ${c.lastName}`, birthDate: c.birthDate, age: ageOn(c.birthDate, today), ...contact })),
        },
      },
      utm: form.utm,
      client_ip: ip,
      user_agent: (request.headers.get('user-agent') || '').slice(0, 300),
    });
    log.info('form_submitted', { registrationId: reg.id, children: form.children.length, email: maskEmail(form.parent.email) });
    await notify(reg.id, deps);
    const owns = await ownsJersey(db, form.parent.email, form.children);
    return [200, { reference: reg.id, jerseysOwned: owns.filter(Boolean).length }];
  });
}

/* ------------------------------------------------------------------ 2. crear el pago */

async function installmentPlanId(deps, price) {
  const { config, db, paypal } = deps;
  const key = `${config.paypal.env}-${config.paypal.clientId.slice(0, 16)}-${PROGRAM.id}-monthly-${price.installmentCount}`;
  const saved = await db.getSetting(`paypal_plan:${key}`);
  if (saved) return saved;
  const plan = await paypal.createInstallmentPlan({
    key, name: PROGRAM.label, enrollmentCents: price.dueTodayCents, installmentCents: price.installmentCents, count: price.installmentCount, currency: price.currency,
  });
  return db.initSetting(`paypal_plan:${key}`, plan.id);
}

export function handleCreate(request, deps) {
  const { config, db, paypal } = deps;
  return publicPost(request, deps, 'create', LIMITS.createPerIp, async (ip) => {
    const { reference, plan, months, quoted } = validateCheckout(await readJsonObject(request, 4096));
    let reg = await db.getById(reference);
    if (!reg) throw new HttpError(404, 'NOT_FOUND', 'Please fill in the form again.');
    if (ENROLLED.includes(reg.status)) throw new HttpError(409, 'ALREADY_ENROLLED', 'This registration is already paid.');

    const today = floridaDate(deps.now());
    if (!reg.consent?.waiver) throw new HttpError(409, 'FORM_OUTDATED', 'Please reload the page and fill in the form again.');
    const owns = await ownsJersey(db, reg.parent_email, reg.children);
    const price = quote(plan, reg.children.length, today, { months, jerseys: owns.filter((o) => !o).length });
    if (!price) throw new HttpError(400, 'PLAN_UNAVAILABLE', 'This payment option is not available right now. Please choose another one.');
    if (price.dueTodayCents !== quoted.dueTodayCents || price.totalCents !== quoted.totalCents) {
      throw new HttpError(409, 'PRICE_CHANGED', 'The price was updated. Please reload the page and review it before paying.');
    }
    await rejectIfEnrolled(db, reg.parent_email, reg.children, today);
    if (plan === 'full' && PROGRAM.programSpots !== null && await db.countProgramChildren() + reg.children.length > PROGRAM.programSpots) {
      throw new HttpError(409, 'SOLD_OUT', 'The four-month program is sold out. You can still register with the monthly option.');
    }

    // Una inscripción tiene un solo pago de PayPal. Si ya empezó otro (cerró la ventana, cambió de plan), sigue en una copia.
    if (reg.status !== 'pending' || reg.paypal_order_id || reg.paypal_subscription_id) {
      const { parent_first_name, parent_last_name, parent_email, parent_phone, zip, children, consent, utm, client_ip, user_agent } = reg;
      reg = await db.insertRegistration({ parent_first_name, parent_last_name, parent_email, parent_phone, zip, children, consent, utm, client_ip, user_agent, ac_synced_status: reg.ac_synced_status === 'pending' ? 'pending' : null });
    }
    const at = new Date(deps.now()).toISOString();
    reg = await db.setPlan(reg.id, {
      plan, currency: price.currency, amount_cents: price.dueTodayCents, total_cents: price.totalCents,
      children: reg.children.map((c, i) => ({ ...c, jersey: plan === 'full' || !owns[i] })),   // para el preencargo
      installment_cents: price.installmentCents, installment_count: price.installmentCount,
      consent: {
        ...reg.consent, terms: { ...await legalRecord(db, 'terms'), acceptedAt: at, ip },
        payment: authorizationText(price), paymentAt: at, paymentIp: ip, quote: price,   // de acá sale el correo con la copia
      },
    });
    if (!reg) throw new HttpError(409, 'CONFLICT', PAYPAL_DOWN);

    const origin = request.headers.get('origin') || config.allowedOrigins[0];
    const subscription = price.installmentCount > 0;   // un pago = orden de PayPal; varios = suscripción finita
    let created;
    try {
      created = !subscription
        ? await paypal.createOrder({
          registrationId: reg.id, amountCents: price.dueTodayCents, currency: price.currency, origin,
          description: `${PROGRAM.label} ${PROGRAM.season}`,
        })
        : await paypal.createSubscription({
          registrationId: reg.id, planId: await installmentPlanId(deps, price), enrollmentCents: price.dueTodayCents,
          installmentCents: price.installmentCents, count: price.installmentCount, currency: price.currency,
          firstDate: price.installmentDates[0], origin,
          subscriber: { firstName: reg.parent_first_name, lastName: reg.parent_last_name, email: reg.parent_email },
        });
    } catch (err) {
      log.error('paypal_create_failed', { registrationId: reg.id, plan, ...errInfo(err) });
      throw new HttpError(502, 'PAYPAL_UNAVAILABLE', PAYPAL_DOWN);
    }
    const valid = subscription ? isSubscriptionId(created?.id) : isPayPalId(created?.id);
    const attached = valid && await db.attachPayPal(reg.id, subscription ? 'paypal_subscription_id' : 'paypal_order_id', created.id);
    if (!attached) {
      log.error('paypal_attach_failed', { registrationId: reg.id, plan });
      throw new HttpError(502, 'PAYPAL_UNAVAILABLE', PAYPAL_DOWN);
    }
    log.info('checkout_created', { registrationId: reg.id, plan, paypalId: created.id, dueTodayCents: price.dueTodayCents });
    return [200, { reference: reg.id, paypalId: created.id }];
  });
}

/* ------------------------------------------------------------------ 3. ¿PayPal cobró? (común a confirm, webhook y cron) */

/** Guarda un cobro que confirmó PayPal. El monto lo valida la función SQL contra lo cotizado. */
async function recordPayment(reg, { id, value, currency }, source, deps) {
  const amountCents = valueToCents(value);
  if (typeof id !== 'string' || !id || amountCents === null) throw new Error('Cobro de PayPal con formato inesperado');
  const out = await deps.db.recordPayment({ registrationId: reg.id, paypalId: id, amountCents, currency, source });
  const level = ['recorded', 'duplicate'].includes(out.result) ? 'info' : 'error';
  log[level]('payment', { registrationId: reg.id, paypalId: id, amountCents, source, ...out });
  return out.status || reg.status;
}

async function settleOrder(reg, source, deps) {
  const { paypal, db } = deps;
  let order = await paypal.getOrder(reg.paypal_order_id);
  if (order.status === 'APPROVED') {
    // Dos pestañas abiertas: si el mismo chico ya se pagó con otra orden, esta no se cobra.
    if (await findEnrolled(db, reg.parent_email, reg.children, floridaDate(deps.now()))) {
      return (await db.setStatus({ registrationId: reg.id, from: ['pending', 'expired'], to: 'failed', source, payload: { reason: 'already_enrolled' } })).status;
    }
    try {
      order = await paypal.captureOrder(reg.paypal_order_id, `capture-${reg.id}`);
    } catch (err) {
      if (!(err instanceof PayPalError && err.paypalIssue === 'ORDER_ALREADY_CAPTURED')) throw err;
      order = await paypal.getOrder(reg.paypal_order_id);
    }
  }
  const capture = extractCapture(order);
  if (!capture || capture.status === 'PENDING') return reg.status;   // todavía no cobró
  if (capture.customId !== reg.id) throw new Error('La orden de PayPal es de otra inscripción');
  if (['DECLINED', 'FAILED'].includes(capture.status)) {
    return (await db.setStatus({ registrationId: reg.id, from: ['pending'], to: 'failed', source, payload: { captureId: capture.id } })).status;
  }
  return recordPayment(reg, capture, source, deps);
}

async function settleSubscription(reg, source, deps) {
  const { paypal, db } = deps;
  const sub = await paypal.getSubscription(reg.paypal_subscription_id);
  if (sub.custom_id !== reg.id) throw new Error('La suscripción de PayPal es de otra inscripción');
  if (sub.status === 'APPROVAL_PENDING' || sub.status === 'APPROVED') return reg.status;
  const now = deps.now();
  const payments = await paypal.listSubscriptionPayments(sub.id, Date.parse(reg.created_at) - 24 * HOUR, now + 24 * HOUR);
  let { status } = reg;
  // De la más vieja a la más nueva: la primera es la matrícula.
  const done = payments.filter((x) => x.status === 'COMPLETED').sort((a, b) => a.time.localeCompare(b.time));
  for (const p of done) status = await recordPayment({ ...reg, status }, p, source, deps);
  if (sub.status === 'CANCELLED' && ['pending', 'expired'].includes(status)) {   // no se pudo cobrar la matrícula
    return (await db.setStatus({ registrationId: reg.id, from: ['pending', 'expired'], to: 'failed', source, payload: { subscription: sub.status } })).status;
  }
  if (['CANCELLED', 'SUSPENDED'].includes(sub.status) && status !== 'paid') {
    const to = sub.status === 'SUSPENDED' ? 'past_due' : 'cancelled';
    const from = to === 'past_due' ? ['active'] : ['active', 'past_due'];
    const out = await db.setStatus({ registrationId: reg.id, from, to, source, payload: { subscription: sub.status } });
    status = out.status || status;
  }
  return status;
}

/** Pone la inscripción al día con lo que dice PayPal y avisa a ActiveCampaign. Devuelve el estado. */
async function settle(reg, source, deps) {
  if (!['pending', 'active', 'past_due', 'expired', 'cancelled'].includes(reg.status)) return reg.status;
  if (!reg.paypal_order_id && !reg.paypal_subscription_id) return reg.status;
  const status = await (reg.paypal_order_id ? settleOrder : settleSubscription)(reg, source, deps);
  if (status !== 'pending') await notify(reg.id, deps);
  return status;
}

/* ------------------------------------------------------------------ 4. confirmar (desde el navegador) */

export function handleConfirm(request, deps) {
  const { db } = deps;
  return publicPost(request, deps, 'confirm', LIMITS.confirmPerIp, async () => {
    const body = await readJsonObject(request, 1024);
    if (!isUuid(body.reference) || Object.keys(body).length !== 1) throw new HttpError(400, 'VALIDATION', 'Invalid reference.');
    const reg = await db.getById(body.reference);
    if (!reg) throw new HttpError(404, 'NOT_FOUND', 'We could not find this registration.');
    let { status } = reg;
    if (!ENROLLED.includes(status)) {
      try {
        status = await settle(reg, 'confirm', deps);
      } catch (err) {
        if (err instanceof PayPalError && err.paypalIssue === 'INSTRUMENT_DECLINED') {
          // El SDK de PayPal reacciona a este código reabriendo la ventana para elegir otro medio de pago.
          throw new HttpError(402, 'INSTRUMENT_DECLINED', 'Your payment method was declined. Please try another one.');
        }
        log.error('confirm_failed', { registrationId: reg.id, ...errInfo(err) });
        // Sin respuesta de PayPal no se afirma nada: la página sigue consultando y el webhook lo cierra igual.
      }
    }
    // Hacia afuera, tres respuestas. Nunca datos personales.
    const state = ENROLLED.includes(status) ? 'enrolled'
      : status === 'pending' ? 'processing'
        : status === 'review' ? 'review' : 'not_paid';
    return [200, {
      state, reference: reg.id, plan: reg.plan, currency: reg.currency, children: reg.children.length,
      jerseys: reg.children.filter((c) => c.jersey).length,
      whatsappUrl: state === 'enrolled' ? deps.config.whatsappUrl || null : null,
      dueTodayCents: reg.amount_cents, totalCents: reg.total_cents, terms: reg.consent?.payment || null,
    }];
  });
}

/* ------------------------------------------------------------------ 5. webhook de PayPal */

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
  const settleFound = async (reg) => {
    if (!reg) { log.warn('webhook_unknown', { type: event.event_type, id: String(r.id).slice(0, 40) }); return; }
    try {
      await settle(reg, 'webhook', deps);
    } catch (err) {
      // Tarjeta rechazada: no hay nada que reintentar, el padre elige otra en la ventana de PayPal.
      if (!(err instanceof PayPalError && err.paypalIssue === 'INSTRUMENT_DECLINED')) throw err;
    }
  };
  switch (event.event_type) {
    case 'CHECKOUT.ORDER.APPROVED':
      if (isPayPalId(r.id)) await settleFound(await db.getByOrderId(r.id));
      return;
    case 'PAYMENT.CAPTURE.COMPLETED':
    case 'PAYMENT.CAPTURE.DENIED':
    case 'PAYMENT.CAPTURE.DECLINED': {
      const orderId = r.supplementary_data?.related_ids?.order_id;
      if (isPayPalId(orderId)) await settleFound(await db.getByOrderId(orderId));
      return;
    }
    case 'PAYMENT.SALE.COMPLETED': {   // matrícula o cuota de una suscripción
      if (!isSubscriptionId(r.billing_agreement_id)) return;
      const reg = await db.getBySubscriptionId(r.billing_agreement_id);
      if (!reg) { await settleFound(null); return; }
      // Se registra con el evento firmado: la lista de cobros de PayPal puede tardar en mostrarlo.
      await recordPayment(reg, { id: r.id, value: r.amount?.total, currency: r.amount?.currency }, 'webhook', deps);
      await notify(reg.id, deps);
      return;
    }
    case 'BILLING.SUBSCRIPTION.PAYMENT.FAILED': {
      const reg = isSubscriptionId(r.id) ? await db.getBySubscriptionId(r.id) : null;
      if (!reg) return;
      await db.setStatus({ registrationId: reg.id, from: ['active'], to: 'past_due', source: 'webhook', payload: { eventId: event.id } });
      await notify(reg.id, deps);
      return;
    }
    case 'BILLING.SUBSCRIPTION.ACTIVATED':
    case 'BILLING.SUBSCRIPTION.CANCELLED':
    case 'BILLING.SUBSCRIPTION.SUSPENDED':
    case 'BILLING.SUBSCRIPTION.EXPIRED':
      if (isSubscriptionId(r.id)) await settleFound(await db.getBySubscriptionId(r.id));
      return;
    case 'PAYMENT.CAPTURE.REFUNDED':
    case 'PAYMENT.CAPTURE.REVERSED':
    case 'PAYMENT.SALE.REFUNDED':
    case 'PAYMENT.SALE.REVERSED': {
      // En REFUNDED el recurso es el reembolso y apunta al cobro; en REVERSED es el cobro.
      const reversed = event.event_type.endsWith('REVERSED');
      const paypalId = reversed ? r.id : (r.sale_id || (r.links || []).find((l) => l.rel === 'up')?.href?.split('/').pop());
      if (typeof paypalId !== 'string') return;
      const out = await db.reversePayment({
        paypalId, to: reversed ? 'reversed' : 'refunded', source: 'webhook',
        amountCents: reversed ? null : valueToCents(String(r.amount?.value ?? r.amount?.total ?? '').replace('-', '')),
      });
      log.warn('payment_reversed', { paypalId, ...out });
      if (out.registration_id) await notify(out.registration_id, deps);
      return;
    }
    default:
      return;   // otros eventos: se aceptan y se ignoran
  }
}

/* ------------------------------------------------------------------ 6. conciliación (cron) */

export async function handleReconcile(request, deps) {
  const { config, db } = deps;
  try {
    if (!config.cronSecret) throw new HttpError(503, 'NOT_CONFIGURED', 'Not configured.');
    const auth = request.headers.get('authorization') || '';
    if (!safeEqual(auth, `Bearer ${config.cronSecret}`)) throw new HttpError(401, 'UNAUTHORIZED', 'Unauthorized.');

    const nowMs = deps.now();
    const summary = { checked: 0, updated: 0, expired: 0, synced: 0, emails: 0, errors: 0 };
    const expire = async (reg, reason) => {
      const out = await db.setStatus({ registrationId: reg.id, from: ['pending'], to: 'expired', source: 'reconcile', payload: { reason } });
      if (out?.result === 'updated') summary.expired += 1;
    };
    // Los correos van primero: la confirmación no puede faltar y los recordatorios tienen fecha.
    if (deps.mailer) summary.emails = await sendEmails(await db.listPaid(), deps, nowMs + EMAILS_MS);
    for (const reg of await db.listUnsettled(new Date(nowMs - 15 * 60_000).toISOString())) {
      if (deps.now() - nowMs > RECONCILE_MS) break;   // deja tiempo para lo que sigue; mañana arranca por las que faltaron
      summary.checked += 1;
      try {
        const status = await settle(reg, 'reconcile', deps);
        if (status !== reg.status) summary.updated += 1;
        // La ventana de PayPal se abrió y nunca se pagó.
        else if (status === 'pending' && nowMs - Date.parse(reg.created_at) > 24 * HOUR) await expire(reg, 'never_approved');
        else await db.touch(reg.id);   // al final de la cola: la próxima corrida empieza por las que no se revisaron
      } catch (err) {
        await db.touch(reg.id);   // también al final de la cola: una con error no puede trabar a las demás
        if (err instanceof PayPalError && err.status === 404) { await expire(reg, 'not_found'); continue; }
        summary.errors += 1;
        log.error('reconcile_item_failed', { registrationId: reg.id, ...errInfo(err) });
      }
    }
    for (const reg of await db.listAbandoned(new Date(nowMs - 24 * HOUR).toISOString())) await expire(reg, 'form_only');
    // Después de conciliar: el que pagó y no había quedado registrado ya figura como pago.
    if (deps.mailer) summary.emails += await sendUnpaidReminders(deps, nowMs + UNPAID_MS);
    if (deps.activeCampaign) {
      for (const reg of (await db.listUnsynced()).slice(0, 20)) { await runSync(reg, deps, { retry: true }); summary.synced += 1; }
    }
    log.info('reconcile_done', summary);
    return json(200, { ok: true, ...summary });
  } catch (err) {
    if (!(err instanceof HttpError)) log.error('reconcile_failed', errInfo(err));
    return errorResponse(err);
  }
}
