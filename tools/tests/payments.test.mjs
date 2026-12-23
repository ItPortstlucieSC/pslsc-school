// Tests de inscripción y pago (sin red): npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import { validateRegistration, ValidationError, ageOn, isPayPalId, isSubscriptionId, childKey } from '../../server/validate.js';
import { centsToValue, valueToCents } from '../../server/money.js';
import { quote, acceptanceText, floridaDate, PROGRAM } from '../../pricing.js';
import { loadConfig, ConfigError } from '../../server/config.js';
import { createPayPal, PayPalError, extractCapture } from '../../server/paypal.js';
import { createActiveCampaign, contactFields, AC_FIELDS, AC_LIST } from '../../server/activecampaign.js';
import { handleRegistration, handleCreate, handleConfirm, handleWebhook, handleReconcile, handleConfig } from '../../server/handlers.js';
import { safeEqual } from '../../server/http.js';

console.log = () => {};
console.error = () => {};

const TODAY = '2026-12-23';
const ORIGIN = 'https://soccer-school.portstluciesc.com';
const kid = (over = {}) => ({ firstName: 'Leo', lastName: 'Pérez', birthDate: '2018-05-10', gender: 'Boy', size: 'Youth M', ...over });
const form = (over = {}) => ({
  parent: { firstName: 'Ana', lastName: 'Pérez', email: ' Ana.Perez@Example.com ', phone: '(772) 555-0100' },
  zip: '34986-1234', children: [kid()], consent: { parentOrGuardian: true }, utm: { utm_source: 'ig' }, ...over,
});

/* ------------------------------------------------------------------ dobles de prueba */

function fakeDb(clock) {
  const regs = new Map(); const payments = new Map(); const settings = new Map();
  const seen = new Set(); const done = new Set(); const rl = new Map();
  const list = (f) => [...regs.values()].filter(f).map((r) => ({ ...r }));
  const patch = (r, f) => Object.assign(r, f, { updated_at: new Date(clock()).toISOString() });
  return {
    regs, payments, settings, limit: null,
    async insertRegistration(row) {
      const at = new Date(clock()).toISOString();
      const r = { id: randomUUID(), created_at: at, updated_at: at, status: 'pending', plan: null, paid_cents: 0, installment_cents: 0, currency: 'USD', paypal_order_id: null, paypal_subscription_id: null, ac_synced_status: null, ...row };
      regs.set(r.id, r); return { ...r };
    },
    async setPlan(id, f) { const r = regs.get(id); if (!r || r.status !== 'pending' || r.paypal_order_id || r.paypal_subscription_id) return null; return { ...patch(r, f) }; },
    async attachPayPal(id, col, v) { const r = regs.get(id); if (!r || r.status !== 'pending' || r[col]) return null; return { ...patch(r, { [col]: v }) }; },
    async getById(id) { return regs.has(id) ? { ...regs.get(id) } : null; },
    async getByOrderId(v) { return list((r) => r.paypal_order_id === v)[0] || null; },
    async getBySubscriptionId(v) { return list((r) => r.paypal_subscription_id === v)[0] || null; },
    async listEnrolled(email) { return list((r) => r.parent_email === email && ['active', 'paid', 'past_due'].includes(r.status)); },
    async listUnsettled(iso) { return list((r) => ['pending', 'active', 'past_due'].includes(r.status) && (r.paypal_order_id || r.paypal_subscription_id) && r.updated_at < iso); },
    async listAbandoned(iso) { return list((r) => r.status === 'pending' && !r.paypal_order_id && !r.paypal_subscription_id && r.created_at < iso); },
    async listUnsynced() { return list((r) => !['expired', 'failed'].includes(r.status) && r.ac_synced_status !== r.status); },
    async setSynced(id, s) { patch(regs.get(id), { ac_synced_status: s }); },
    async touch(id) { patch(regs.get(id), {}); },
    // Mismas reglas que school_record_payment (el SQL real se prueba aparte, en Postgres).
    async recordPayment({ registrationId, paypalId, amountCents, currency }) {
      const r = regs.get(registrationId);
      if (payments.has(paypalId)) return { result: payments.get(paypalId) === r.id ? 'duplicate' : 'conflict', status: r.status };
      payments.set(paypalId, r.id);
      const expected = r.paid_cents === 0 ? r.amount_cents : r.installment_cents;
      if (currency !== r.currency || amountCents !== expected || r.paid_cents + amountCents > r.total_cents) { r.status = 'review'; return { result: 'mismatch', status: 'review' }; }
      r.paid_cents += amountCents; r.status = r.paid_cents >= r.total_cents ? 'paid' : 'active';
      return { result: 'recorded', status: r.status };
    },
    async reversePayment({ paypalId, to }) {
      const r = regs.get(payments.get(paypalId)); if (!r) return { result: 'not_found' };
      r.status = r.plan === 'full' ? to : 'review'; return { result: 'updated', registration_id: r.id, status: r.status };
    },
    async setStatus({ registrationId, from, to }) {
      const r = regs.get(registrationId); if (!from.includes(r.status)) return { result: 'unchanged', status: r.status };
      patch(r, { status: to }); return { result: 'updated', status: to };
    },
    async getSetting(k) { return settings.get(k) || null; },
    async initSetting(k, v) { if (!settings.has(k)) settings.set(k, v); return settings.get(k); },
    async webhookBegin(id) { if (done.has(id)) return 'done'; const s = seen.has(id) ? 'retry' : 'new'; seen.add(id); return s; },
    async webhookDone(id) { done.add(id); },
    async rateLimit(key, limit) { const n = (rl.get(key) || 0) + 1; rl.set(key, n); return n <= (this.limit ?? limit); },
  };
}

function fakePayPal() {
  const orders = new Map(); const subs = new Map(); let n = 0;
  return {
    orders, subs, captures: 0, plans: 0, verify: true, decline: false, captureStatus: 'COMPLETED', down: false,
    async createOrder({ registrationId, amountCents, currency }) {
      const id = `ORDER${String(++n).padStart(8, '0')}`;
      orders.set(id, { id, status: 'CREATED', reg: registrationId, value: centsToValue(amountCents), currency }); return { id };
    },
    async getOrder(id) { if (this.down) throw new PayPalError('x', { status: 0 }); const o = orders.get(id); if (!o) throw new PayPalError('nf', { status: 404 }); return this.view(o); },
    async captureOrder(id) {
      const o = orders.get(id);
      if (this.decline) throw new PayPalError('d', { status: 422, issue: 'INSTRUMENT_DECLINED' });
      if (o.cap) throw new PayPalError('d', { status: 422, issue: 'ORDER_ALREADY_CAPTURED' });
      this.captures += 1; o.status = 'COMPLETED'; o.cap = `CAP${id.slice(-8)}X`; return this.view(o);
    },
    view(o) {
      return { id: o.id, status: o.status, purchase_units: [{ custom_id: o.reg, payments: { captures: o.cap ? [{ id: o.cap, status: this.captureStatus, custom_id: o.reg, amount: { currency_code: o.currency, value: o.value } }] : [] } }] };
    },
    async createInstallmentPlan() { this.plans += 1; return { id: `P-${this.plans}` }; },
    async createSubscription(a) { const id = `I-SUB${String(++n).padStart(8, '0')}`; subs.set(id, { id, status: 'APPROVAL_PENDING', custom_id: a.registrationId, args: a, tx: [] }); return { id }; },
    async getSubscription(id) { if (this.down) throw new PayPalError('x', { status: 0 }); return { ...subs.get(id) }; },
    async listSubscriptionPayments(id) { return subs.get(id).tx; },
    async verifyWebhook() { return this.verify; },
  };
}

function setup(over = {}) {
  let now = Date.parse('2026-12-23T15:00:00Z');
  const synced = [];
  return {
    config: { allowedOrigins: [ORIGIN], cronSecret: 'c'.repeat(64), turnstileSecret: null, paypal: { env: 'sandbox', clientId: 'client-id-de-prueba-123' } },
    db: fakeDb(() => now), paypal: fakePayPal(), synced,
    activeCampaign: { async sync(reg, children) { synced.push({ status: reg.status, email: reg.parent_email, children: children.map((c) => c.firstName) }); } },
    now: () => now, advance(ms) { now += ms; }, ...over,
  };
}

const post = (body, { headers = {}, method = 'POST', raw } = {}) => new Request(`${ORIGIN}/api/x`, {
  method, headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-real-ip': '1.2.3.4', ...headers },
  body: method === 'GET' ? undefined : (raw ?? JSON.stringify(body)),
});
const run = async (handler, body, d, opts) => { const res = await handler(post(body, opts), d); return { status: res.status, ...(await res.json()) }; };
const submit = (d, body = form()) => run(handleRegistration, body, d);
const pay = (d, reference, plan, children = 1, over = {}) => {
  const q = quote(plan, children, floridaDate(d.now())) || { dueTodayCents: 1, totalCents: 1 };
  return run(handleCreate, { reference, plan, accepted: true, quoted: { dueTodayCents: q.dueTodayCents, totalCents: q.totalCents }, ...over }, d);
};
const confirm = (d, reference) => run(handleConfirm, { reference }, d);
const start = async (d, plan, body = form()) => { const f = await submit(d, body); return pay(d, f.reference, plan, body.children.length); };
let ev = 0;
const hook = async (d, event_type, resource, id = `WH-${ev += 1}`) => (await handleWebhook(post({ id, event_type, resource }), d)).status;
const cron = async (d) => (await handleReconcile(new Request(ORIGIN, { headers: { authorization: `Bearer ${'c'.repeat(64)}` } }), d)).json();
const approveSub = (d, id, value = '100.00') => { const s = d.paypal.subs.get(id); s.status = 'ACTIVE'; s.tx.push({ id: `TX${id.slice(-8)}${s.tx.length}`, status: 'COMPLETED', time: `2026-12-2${3 + s.tx.length}`, value, currency: 'USD' }); return s; };

/* ------------------------------------------------------------------ precios */

test('precios: 250 en un pago, 270 en matrícula de 100 + 2 de 85', () => {
  assert.equal(quote('full', 1, TODAY).totalCents, 25000);
  const q = quote('installments', 1, TODAY);
  assert.deepEqual([q.dueTodayCents, q.installmentCents, q.installmentCount, q.totalCents], [10000, 8500, 2, 27000]);
  assert.deepEqual(q.installmentDates, ['2027-02-01', '2027-03-01']);
  assert.equal(quote('installments', 3, TODAY).totalCents, 81000);
});

test('precios: proporcional por mes de ingreso y cierre', () => {
  assert.equal(quote('full', 1, '2027-01-31').totalCents, 25000);
  assert.equal(quote('full', 1, '2027-02-01').totalCents, 18750);
  assert.equal(quote('installments', 1, '2027-02-10').totalCents, 20250);
  assert.equal(quote('full', 1, '2027-03-05').totalCents, 12500);
  assert.equal(quote('installments', 1, '2027-03-05'), null);
  assert.equal(quote('full', 1, '2027-05-01'), null);
  assert.equal(quote('full', 0, TODAY), null);
  assert.equal(quote('full', PROGRAM.maxChildren + 1, TODAY), null);
  assert.equal(quote('gratis', 1, TODAY), null);
});

test('precios: el tramo se decide con la hora de Florida', () => {
  assert.equal(floridaDate(Date.parse('2027-02-01T03:00:00Z')), '2027-01-31');
});

test('precios: el texto que se acepta dice montos, fechas y que no se renueva', () => {
  assert.match(acceptanceText(quote('installments', 1, TODAY)), /\$100 today.*2 automatic payments of \$85 on February 1, 2027 and March 1, 2027 \(\$270 in total\).*do not renew/);
  assert.match(acceptanceText(quote('full', 1, TODAY)), /\$250 today.*does not renew/);
});

test('montos en centavos', () => {
  assert.equal(centsToValue(15005), '150.05');
  assert.equal(valueToCents('150.00'), 15000);
  assert.equal(valueToCents('150.5'), 15050);
  assert.equal(valueToCents('1e5'), null);
  assert.equal(valueToCents(150), null);
});

/* ------------------------------------------------------------------ validación y configuración */

test('formulario: normaliza y valida', () => {
  const v = validateRegistration(form(), { today: TODAY });
  assert.equal(v.parent.email, 'ana.perez@example.com');
  assert.equal(v.parent.phone, '7725550100');
  assert.equal(v.zip, '34986');
  const bad = (over) => () => validateRegistration(form(over), { today: TODAY });
  assert.throws(bad({ company: 'bot' }), ValidationError);
  assert.throws(bad({ amount: 1 }), ValidationError);
  assert.throws(bad({ parent: { ...form().parent, email: 'no-mail' } }), ValidationError);
  assert.throws(bad({ parent: { ...form().parent, phone: '' } }), ValidationError);
  assert.throws(bad({ parent: { ...form().parent, firstName: '<script>' } }), ValidationError);
  assert.throws(bad({ children: [] }), ValidationError);
  assert.throws(bad({ children: [kid({ birthDate: '2024-01-01' })] }), /5–13/);
  assert.throws(bad({ children: [kid({ birthDate: '2018-02-30' })] }), /Invalid date/);
  assert.throws(bad({ children: [kid({ size: 'XXL' })] }), /size/);
  assert.throws(bad({ children: [kid({ gender: '' })] }), /gender/);
  assert.throws(bad({ children: [kid(), kid({ firstName: 'LEO' })] }), /twice/);
  assert.throws(bad({ consent: { parentOrGuardian: false } }), ValidationError);
});

test('edad, IDs y comparación de chicos', () => {
  assert.equal(ageOn('2018-11-27', '2026-11-26'), 7);
  assert.ok(isPayPalId('5O190127TN364715T') && !isPayPalId('../../v1/oauth2'));
  assert.ok(isSubscriptionId('I-BW452GLLEP1G') && !isSubscriptionId('BW452GLLEP1G'));
  assert.equal(childKey(kid()), childKey(kid({ lastName: 'PEREZ' })));
});

test('config: falla cerrado, y las previews nunca cobran de verdad', () => {
  const base = {
    PAYPAL_ENV: 'sandbox', PAYPAL_CLIENT_ID: 'x', PAYPAL_CLIENT_SECRET: 'y', PAYPAL_WEBHOOK_ID: 'z',
    SUPABASE_URL: 'https://abcd.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'k', ALLOWED_ORIGINS: ORIGIN,
  };
  const bad = (over) => () => loadConfig({ ...base, ...over });
  for (const over of [{ PAYPAL_ENV: '' }, { PAYPAL_ENV: 'prod' }, { PAYPAL_CLIENT_SECRET: ' ' }, { ALLOWED_ORIGINS: '*' }, { SUPABASE_URL: 'https://evil.com' }, { AC_API_URL: 'https://a.api-us1.com' }, { AC_API_URL: 'https://evil.com', AC_API_KEY: 'k' }, { VERCEL_ENV: 'preview', PAYPAL_ENV: 'live' }]) {
    assert.throws(bad(over), ConfigError, JSON.stringify(over));
  }
  assert.equal(loadConfig(base).activeCampaign, null);
  assert.deepEqual(loadConfig({ ...base, VERCEL_ENV: 'preview', VERCEL_BRANCH_URL: 'x-git-vivenu.vercel.app' }).allowedOrigins, [ORIGIN, 'https://x-git-vivenu.vercel.app']);
  assert.equal(loadConfig({ ...base, AC_API_URL: 'https://a.api-us1.com/', AC_API_KEY: 'k' }).activeCampaign.test, true);
});

/* ------------------------------------------------------------------ formulario -> pago */

test('formulario: guarda, manda a ActiveCampaign y no devuelve datos personales', async () => {
  const d = setup();
  const out = await submit(d);
  assert.equal(out.status, 200);
  assert.deepEqual(Object.keys(out).sort(), ['ok', 'reference', 'status']);
  assert.deepEqual(d.synced, [{ status: 'pending', email: 'ana.perez@example.com', children: ['Leo'] }]);
});

test('formulario: si ActiveCampaign falla, la inscripción sigue y el cron lo reintenta', async () => {
  const d = setup();
  const ok = d.activeCampaign.sync;
  d.activeCampaign.sync = async () => { throw new Error('caído'); };
  assert.equal((await submit(d)).status, 200);
  d.activeCampaign.sync = ok;
  await cron(d);
  assert.equal(d.synced.length, 1);
});

test('endpoints: origen, método, content-type, tamaño y rate limit', async () => {
  const d = setup();
  assert.equal((await run(handleRegistration, form(), d, { headers: { origin: 'https://evil.com' } })).status, 403);
  assert.equal((await run(handleRegistration, null, d, { method: 'GET' })).status, 405);
  assert.equal((await run(handleRegistration, null, d, { headers: { 'content-type': 'text/plain' }, raw: 'x' })).status, 415);
  assert.equal((await run(handleRegistration, null, d, { raw: JSON.stringify({ a: 'x'.repeat(20_000) }) })).status, 413);
  assert.equal(d.db.regs.size, 0);
  d.db.limit = 0;
  assert.equal((await submit(d)).status, 429);
});

test('config público: solo client ID y entorno', async () => {
  assert.deepEqual(await handleConfig(null, setup()).json(), { ok: true, env: 'sandbox', clientId: 'client-id-de-prueba-123' });
});

test('crear pago: el monto sale del servidor; si la página mostraba otro, no cobra', async () => {
  const d = setup();
  const f = await submit(d);
  assert.equal((await pay(d, f.reference, 'full', 1, { quoted: { dueTodayCents: 100, totalCents: 100 } })).code, 'PRICE_CHANGED');
  assert.equal((await pay(d, f.reference, 'full', 1, { accepted: false })).status, 400);
  assert.equal((await pay(d, f.reference, 'full', 1, { amount: 1 })).status, 400);
  assert.equal(d.paypal.orders.size, 0);
  const p = await pay(d, f.reference, 'full');
  assert.equal(d.paypal.orders.get(p.paypalId).value, '250.00');
  assert.match(d.db.regs.get(p.reference).consent.payment, /one-time payment/);
});

test('crear pago: live bloqueado hasta que el club confirme', async () => {
  const d = setup();
  d.config.paypal.env = 'live';
  const f = await submit(d);
  assert.equal((await pay(d, f.reference, 'full')).code, 'NOT_OPEN');
});

test('crear pago: si PayPal falla no queda nada a medio cobrar y se puede reintentar', async () => {
  const d = setup();
  const f = await submit(d);
  const ok = d.paypal.createOrder;
  d.paypal.createOrder = async () => { throw new PayPalError('secreto', { status: 500 }); };
  const out = await pay(d, f.reference, 'full');
  assert.equal(out.status, 502);
  assert.ok(!JSON.stringify(out).includes('secreto'));
  d.paypal.createOrder = ok;
  assert.equal((await pay(d, f.reference, 'full')).status, 200);
});

/* ------------------------------------------------------------------ pago único */

test('pago único: hasta que PayPal no cobra, nunca dice "enrolled"', async () => {
  const d = setup();
  const p = await start(d, 'full');
  assert.equal((await confirm(d, p.reference)).state, 'processing');        // abrió la ventana y no aprobó
  d.paypal.orders.get(p.paypalId).status = 'APPROVED';
  const out = await confirm(d, p.reference);
  assert.equal(out.state, 'enrolled');
  assert.equal(d.db.regs.get(p.reference).status, 'paid');
  assert.deepEqual(d.synced.map((s) => s.status), ['pending', 'paid']);
  await Promise.all([confirm(d, p.reference), confirm(d, p.reference)]);    // recargar la página no cobra de nuevo
  assert.equal(d.paypal.captures, 1);
});

test('pago único: el padre paga y cierra la página -> lo cierra el webhook', async () => {
  const d = setup();
  const p = await start(d, 'full');
  d.paypal.orders.get(p.paypalId).status = 'APPROVED';
  assert.equal(await hook(d, 'CHECKOUT.ORDER.APPROVED', { id: p.paypalId }), 200);
  assert.equal(d.db.regs.get(p.reference).status, 'paid');
  assert.equal((await confirm(d, p.reference)).state, 'enrolled');          // vuelve a abrir la página
});

test('pago único: tampoco llegó el webhook -> lo cierra el cron', async () => {
  const d = setup();
  const p = await start(d, 'full');
  d.paypal.orders.get(p.paypalId).status = 'APPROVED';
  d.advance(20 * 60_000);
  assert.equal((await cron(d)).updated, 1);
  assert.equal(d.db.regs.get(p.reference).status, 'paid');
});

test('pago único: PayPal no responde o deja el cobro pendiente -> "processing"', async () => {
  const d = setup();
  const p = await start(d, 'full');
  d.paypal.down = true;
  assert.equal((await confirm(d, p.reference)).state, 'processing');
  d.paypal.down = false; d.paypal.captureStatus = 'PENDING';
  d.paypal.orders.get(p.paypalId).status = 'APPROVED';
  assert.equal((await confirm(d, p.reference)).state, 'processing');
  d.paypal.captureStatus = 'COMPLETED';
  assert.equal(await hook(d, 'PAYMENT.CAPTURE.COMPLETED', { id: 'x', supplementary_data: { related_ids: { order_id: p.paypalId } } }), 200);
  assert.equal(d.db.regs.get(p.reference).status, 'paid');
});

test('pago único: tarjeta rechazada -> elige otra y paga', async () => {
  const d = setup();
  const p = await start(d, 'full');
  d.paypal.orders.get(p.paypalId).status = 'APPROVED';
  d.paypal.decline = true;
  const out = await confirm(d, p.reference);
  assert.deepEqual([out.status, out.code], [402, 'INSTRUMENT_DECLINED']);
  assert.equal(await hook(d, 'CHECKOUT.ORDER.APPROVED', { id: p.paypalId }), 200);
  d.paypal.decline = false;
  assert.equal((await confirm(d, p.reference)).state, 'enrolled');
});

test('pago único: monto distinto -> review, nunca confirmado', async () => {
  const d = setup();
  const p = await start(d, 'full');
  Object.assign(d.paypal.orders.get(p.paypalId), { status: 'APPROVED', value: '1.00' });
  assert.equal((await confirm(d, p.reference)).state, 'review');
});

test('no se cobra dos veces al mismo chico', async () => {
  const d = setup();
  const p = await start(d, 'full');
  const second = await submit(d);                                           // otra pestaña, antes de pagar
  d.paypal.orders.get(p.paypalId).status = 'APPROVED';
  await confirm(d, p.reference);
  assert.equal((await pay(d, second.reference, 'full')).code, 'ALREADY_ENROLLED');
  assert.equal((await pay(d, p.reference, 'full')).code, 'ALREADY_ENROLLED');
  assert.equal((await submit(d)).code, 'ALREADY_ENROLLED');
});

test('un hermano que se suma después no pisa al primero en ActiveCampaign', async () => {
  const d = setup();
  const p = await start(d, 'full');
  d.paypal.orders.get(p.paypalId).status = 'APPROVED';
  await confirm(d, p.reference);
  const q = await start(d, 'full', form({ children: [kid({ firstName: 'Mia' })] }));
  assert.equal(d.synced.length, 2);                                         // el formulario sin pagar no pisa nada
  d.paypal.orders.get(q.paypalId).status = 'APPROVED';
  await confirm(d, q.reference);
  assert.deepEqual(d.synced.at(-1).children, ['Leo', 'Mia']);
});

test('cambiar de plan después de abrir PayPal crea otro pago y no mezcla montos', async () => {
  const d = setup();
  const a = await start(d, 'full');
  const b = await pay(d, a.reference, 'installments');
  assert.equal(b.status, 200);
  assert.notEqual(a.reference, b.reference);
  assert.equal(d.db.regs.get(a.reference).total_cents, 25000);
  assert.equal(d.db.regs.get(b.reference).total_cents, 27000);
});

/* ------------------------------------------------------------------ matrícula + 2 cuotas */

test('cuotas: 100 hoy, dos de 85 y termina', async () => {
  const d = setup();
  const p = await start(d, 'installments');
  const { args } = d.paypal.subs.get(p.paypalId);
  assert.deepEqual([args.enrollmentCents, args.installmentCents, args.count, args.firstDate], [10000, 8500, 2, '2027-02-01']);
  assert.equal((await confirm(d, p.reference)).state, 'processing');
  d.paypal.subs.get(p.paypalId).status = 'ACTIVE';
  assert.equal((await confirm(d, p.reference)).state, 'processing');        // aprobada, pero la matrícula todavía no entró
  approveSub(d, p.paypalId);
  assert.equal((await confirm(d, p.reference)).state, 'enrolled');
  const reg = d.db.regs.get(p.reference);
  assert.deepEqual([reg.status, reg.paid_cents], ['active', 10000]);

  const sale = (id) => ({ id, billing_agreement_id: p.paypalId, amount: { total: '85.00', currency: 'USD' } });
  await hook(d, 'PAYMENT.SALE.COMPLETED', sale('SALE1'));
  await hook(d, 'PAYMENT.SALE.COMPLETED', sale('SALE1'));                   // PayPal repite avisos: no suma dos veces
  assert.deepEqual([reg.status, reg.paid_cents], ['active', 18500]);
  await hook(d, 'PAYMENT.SALE.COMPLETED', sale('SALE2'));
  assert.deepEqual([reg.status, reg.paid_cents], ['paid', 27000]);
  assert.deepEqual(d.synced.map((s) => s.status), ['pending', 'active', 'paid']);
});

test('cuotas: el plan de PayPal se crea una sola vez', async () => {
  const d = setup();
  await start(d, 'installments');
  await start(d, 'installments', form({ parent: { ...form().parent, email: 'otro@example.com' } }));
  assert.equal(d.paypal.plans, 1);
});

test('cuotas: el aviso de la matrícula llega antes que la lista de PayPal', async () => {
  const d = setup();
  const p = await start(d, 'installments');
  await hook(d, 'PAYMENT.SALE.COMPLETED', { id: 'FEE1', billing_agreement_id: p.paypalId, amount: { total: '100.00', currency: 'USD' } });
  assert.equal((await confirm(d, p.reference)).state, 'enrolled');
});

test('cuotas: falla una -> past_due y avisa a AC; si después se cobra, vuelve', async () => {
  const d = setup();
  const p = await start(d, 'installments');
  approveSub(d, p.paypalId); await confirm(d, p.reference);
  const reg = d.db.regs.get(p.reference);
  await hook(d, 'BILLING.SUBSCRIPTION.PAYMENT.FAILED', { id: p.paypalId });
  assert.equal(reg.status, 'past_due');
  assert.equal(d.synced.at(-1).status, 'past_due');
  await hook(d, 'PAYMENT.SALE.COMPLETED', { id: 'S9', billing_agreement_id: p.paypalId, amount: { total: '85.00', currency: 'USD' } });
  assert.equal(reg.status, 'active');
});

test('cuotas: matrícula rechazada -> no inscripto; cancelar a mitad -> cancelled', async () => {
  const d = setup();
  const p = await start(d, 'installments');
  d.paypal.subs.get(p.paypalId).status = 'CANCELLED';
  assert.equal((await confirm(d, p.reference)).state, 'not_paid');
  const q = await pay(d, p.reference, 'installments');
  approveSub(d, q.paypalId); await confirm(d, q.reference);
  d.paypal.subs.get(q.paypalId).status = 'CANCELLED';
  await hook(d, 'BILLING.SUBSCRIPTION.CANCELLED', { id: q.paypalId });
  assert.equal(d.db.regs.get(q.reference).status, 'cancelled');
});

/* ------------------------------------------------------------------ webhook y cron */

test('webhook: firma inválida no toca nada; duplicado se ignora; base caída -> PayPal reintenta', async () => {
  const d = setup();
  const p = await start(d, 'full');
  d.paypal.orders.get(p.paypalId).status = 'APPROVED';
  d.paypal.verify = false;
  assert.equal(await hook(d, 'CHECKOUT.ORDER.APPROVED', { id: p.paypalId }), 400);
  assert.equal(d.db.regs.get(p.reference).status, 'pending');
  d.paypal.verify = true;
  const real = d.db.getByOrderId;
  d.db.getByOrderId = async () => { throw new Error('caída'); };
  assert.equal(await hook(d, 'CHECKOUT.ORDER.APPROVED', { id: p.paypalId }, 'WH-R'), 500);
  d.db.getByOrderId = real;
  assert.equal(await hook(d, 'CHECKOUT.ORDER.APPROVED', { id: p.paypalId }, 'WH-R'), 200);
  assert.equal(d.db.regs.get(p.reference).status, 'paid');
  assert.equal(await hook(d, 'CHECKOUT.ORDER.APPROVED', { id: p.paypalId }, 'WH-R'), 200);
  assert.equal(d.paypal.captures, 1);
});

test('webhook: reembolso', async () => {
  const d = setup();
  const p = await start(d, 'full');
  d.paypal.orders.get(p.paypalId).status = 'APPROVED';
  await confirm(d, p.reference);
  const cap = [...d.db.payments.keys()][0];
  await hook(d, 'PAYMENT.CAPTURE.REFUNDED', { id: 'REF1', amount: { value: '250.00' }, links: [{ rel: 'up', href: `https://api-m.paypal.com/v2/payments/captures/${cap}` }] });
  assert.equal(d.db.regs.get(p.reference).status, 'refunded');
  assert.equal(d.synced.at(-1).status, 'refunded');
});

test('cron: exige el secreto y vence lo que nunca se pagó', async () => {
  const d = setup();
  assert.equal((await handleReconcile(new Request(ORIGIN, { headers: { authorization: 'Bearer no' } }), d)).status, 401);
  const p = await start(d, 'full');
  const f = await submit(d, form({ parent: { ...form().parent, email: 'z@example.com' } }));
  d.advance(49 * 3600_000);
  assert.equal((await cron(d)).expired, 2);
  assert.equal(d.db.regs.get(p.reference).status, 'expired');
  assert.equal(d.db.regs.get(f.reference).status, 'expired');
});

/* ------------------------------------------------------------------ clientes HTTP (fetch simulado) */

const paypalWith = (handler) => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body && init.body.startsWith('{') ? JSON.parse(init.body) : init.body });
    if (url.endsWith('/v1/oauth2/token')) return Response.json({ access_token: 'T', expires_in: 3600 });
    return handler(url, init, calls);
  };
  return { calls, client: createPayPal({ baseUrl: 'https://api-m.sandbox.paypal.com', clientId: 'a', clientSecret: 'b', webhookId: 'w', fetchImpl, backoffMs: 1 }) };
};

test('cliente PayPal: token cacheado, Request-Id fijo y reintento de 5xx', async () => {
  let fail = 1;
  const { calls, client } = paypalWith((url) => (url.endsWith('/capture') && fail-- > 0 ? new Response('{}', { status: 503 }) : Response.json({ id: 'ORDERX1234567' })));
  await client.captureOrder('ORDERX1234567', 'capture-1');
  assert.equal(calls.filter((c) => c.url.endsWith('/token')).length, 1);
  const caps = calls.filter((c) => c.url.endsWith('/capture'));
  assert.deepEqual(caps.map((c) => c.headers['PayPal-Request-Id']), ['capture-1', 'capture-1']);
});

test('cliente PayPal: la suscripción lleva matrícula, 2 cobros y vuelve a la confirmación', async () => {
  const { calls, client } = paypalWith(() => Response.json({ id: 'I-ABCDEFGH' }));
  const id = randomUUID();
  await client.createSubscription({ registrationId: id, planId: 'P-1', enrollmentCents: 10000, installmentCents: 8500, count: 2, currency: 'USD', firstDate: '2027-02-01', origin: ORIGIN, subscriber: { firstName: 'A', lastName: 'B', email: 'a@b.co' } });
  const { body } = calls.at(-1);
  assert.equal(body.custom_id, id);
  assert.equal(body.start_time, '2027-02-01T14:00:00Z');
  assert.equal(body.plan.billing_cycles[0].total_cycles, 2);
  assert.equal(body.plan.billing_cycles[0].pricing_scheme.fixed_price.value, '85.00');
  assert.equal(body.plan.payment_preferences.setup_fee.value, '100.00');
  assert.equal(body.plan.payment_preferences.setup_fee_failure_action, 'CANCEL');
  assert.equal(body.application_context.return_url, `${ORIGIN}/confirmation?ref=${id}`);
});

test('cliente PayPal: IDs raros no cambian la URL y un certificado ajeno no verifica', async () => {
  const { client } = paypalWith(() => { throw new Error('no debería llamar'); });
  assert.throws(() => client.captureOrder('../../v1/vault', 'r'), PayPalError);
  assert.throws(() => client.getSubscription('../x'), PayPalError);
  const headers = new Headers({ 'paypal-cert-url': 'https://evil.com/c.pem', 'paypal-transmission-id': '1', 'paypal-transmission-sig': 's', 'paypal-transmission-time': 't' });
  assert.equal(await client.verifyWebhook(headers, {}), false);
  assert.equal(extractCapture({}), null);
  assert.ok(safeEqual('abc', 'abc') && !safeEqual('abc', 'abd'));
});

test('ActiveCampaign: un contacto por mail, campos por etiqueta, nota y tag al final', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const path = url.split('/api/3/')[1]; calls.push({ path, method: init.method, body: init.body && JSON.parse(init.body) });
    if (path.startsWith('fields')) return Response.json({ fields: AC_FIELDS.slice(0, -1).map(([perstag], i) => ({ id: String(i), perstag })) });
    if (path.startsWith('tags?')) return Response.json({ tags: [] });
    if (path === 'tags') return Response.json({ tag: { id: '9' } });
    if (path.startsWith('lists')) return Response.json({ lists: [{ id: '40', name: AC_LIST }] });
    return Response.json({ contact: { id: '77' } });
  };
  const missing = [];
  const ac = createActiveCampaign({ url: 'https://a.api-us1.com', apiKey: 'k', test: true, fetchImpl, onMissing: (m) => missing.push(...m) });
  const reg = { id: 'ref', status: 'active', plan: 'installments', paid_cents: 10000, total_cents: 27000, parent_email: 'a@b.co', parent_first_name: 'Ana', parent_last_name: 'P', parent_phone: '772', zip: '34986', children: [kid()] };
  const kids = Array.from({ length: 5 }, (_, i) => kid({ firstName: `Kid${i}` }));
  await ac.sync(reg, kids);
  const sync = calls.find((c) => c.path === 'contact/sync').body.contact;
  assert.equal(sync.email, 'a@b.co');
  assert.equal(sync.fieldValues.length, AC_FIELDS.length - 1);
  assert.deepEqual(missing, ['SCHOOL_CHILD_5_SIZE']);                       // falta en AC: avisa, no rompe
  assert.match(calls.find((c) => c.path === 'notes').body.note.note, /Paid \$100 of \$270[\s\S]*Leo Pérez, born 05\/10\/2018, Boy, size Youth M/);
  assert.equal(calls.find((c) => c.path === 'tags').body.tag.tag, 'TEST - Soccer School 2027 - Enrolled');
  assert.equal(calls.at(-1).path, 'contactTags');
  assert.equal(contactFields(reg, kids).SCHOOL_BALANCE, '$170');
});

test('ActiveCampaign: suscribe a la lista solo al que pagó y nunca re-suscribe una baja', async () => {
  const run = async ({ status, lists = [{ id: '40', name: AC_LIST }], memberships = [] }) => {
    const calls = []; const missing = [];
    const fetchImpl = async (url, init) => {
      const path = url.split('/api/3/')[1]; calls.push({ path, method: init.method, body: init.body && JSON.parse(init.body) });
      if (path.startsWith('fields')) return Response.json({ fields: AC_FIELDS.map(([perstag], i) => ({ id: String(i), perstag })) });
      if (path.startsWith('lists')) return Response.json({ lists });
      if (path.startsWith('contacts/')) return Response.json({ contactLists: memberships });
      if (path.startsWith('tags')) return Response.json({ tags: [], tag: { id: '9' } });
      return Response.json({ contact: { id: '77' } });
    };
    const ac = createActiveCampaign({ url: 'https://a.api-us1.com', apiKey: 'k', test: true, fetchImpl, onMissing: (m) => missing.push(...m) });
    await ac.sync({ id: 'ref', status, plan: 'full', paid_cents: 25000, total_cents: 25000, parent_email: 'a@b.co', parent_first_name: 'Ana', parent_last_name: 'P', zip: '34986', children: [kid()] }, [kid()]);
    assert.equal(calls.at(-1).path, 'contactTags');                          // la etiqueta dispara el mail: siempre última
    return { missing, subs: calls.filter((c) => c.path === 'contactLists').map((c) => c.body.contactList) };
  };
  assert.deepEqual((await run({ status: 'paid' })).subs, [{ list: '40', contact: '77', status: 1 }]);
  assert.deepEqual((await run({ status: 'pending' })).subs, []);
  assert.deepEqual((await run({ status: 'paid', memberships: [{ list: '40', status: '2' }] })).subs, []);
  const noList = await run({ status: 'paid', lists: [] });
  assert.deepEqual(noList.subs, []);
  assert.equal(noList.missing.length, 1);
});
