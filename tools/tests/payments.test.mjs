// Tests de inscripción y pago (sin red): npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import { validateRegistration, ValidationError, ageOn, isPayPalId, isSubscriptionId, childKey } from '../../server/validate.js';
import { centsToValue, valueToCents } from '../../server/money.js';
import { quote, isOpen, authorizationText, termCovered, floridaDate, PROGRAM } from '../../pricing.js';
import { WAIVER_VERSION, WAIVER_NOTICE } from '../../waiver.js';
import { TERMS_VERSION } from '../../terms.js';
import { LEGAL } from '../../server/legal.js';
import { createMailer } from '../../server/mailer.js';
import { dueEmails } from '../../server/emails.js';
import { readUtms } from '../../analytics.js';
import { createDb, syncKey } from '../../server/db.js';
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
  parent: { firstName: 'Ana', lastName: 'Pérez', email: ' Ana.Perez@Example.com ', phone: '(772) 555-0100', relationship: 'Mother', address: '1 Main St', city: 'Port St. Lucie', state: 'FL' },
  zip: '34986-1234', children: [kid()], consent: { parentOrGuardian: true, waiver: true, waiverVersion: WAIVER_VERSION }, utm: { utm_source: 'ig' }, ...over,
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
    async listUnsynced() { return list((r) => !['expired', 'failed'].includes(r.status) && r.ac_synced_status !== syncKey(r)); },
    async listJerseyOwners(email) { return list((r) => r.parent_email === email && ['active', 'paid', 'past_due', 'cancelled'].includes(r.status)).flatMap((r) => r.children.filter((c) => c.jersey)); },
    async listPaid() { return list((r) => ['active', 'paid', 'past_due'].includes(r.status)); },
    async listUnpaid(iso) { return list((r) => ['pending', 'expired', 'failed'].includes(r.status) && r.created_at >= iso).sort((a, b) => b.created_at.localeCompare(a.created_at)); },
    async listPaidEmails() { return new Set(list((r) => !['pending', 'expired', 'failed'].includes(r.status)).map((r) => r.parent_email)); },
    async sentEmails(keys) { return new Set(keys.filter((k) => settings.has(k))); },
    async countProgramChildren() { return list((r) => r.plan === 'full' && ['active', 'paid', 'past_due'].includes(r.status)).reduce((n, r) => n + r.children.length, 0); },
    async claimSync(id, s) { const r = regs.get(id); if ([s, `sending_${s}`].includes(r.ac_synced_status)) return false; r.ac_synced_status = `sending_${s}`; return true; },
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
      r.status = r.installment_count === 0 ? to : 'review'; return { result: 'updated', registration_id: r.id, status: r.status };
    },
    async setStatus({ registrationId, from, to }) {
      const r = regs.get(registrationId); if (!from.includes(r.status)) return { result: 'unchanged', status: r.status };
      patch(r, { status: to }); return { result: 'updated', status: to };
    },
    async getSetting(k) { return settings.get(k) || null; },
    async initSetting(k, v) { if (!settings.has(k)) settings.set(k, v); return settings.get(k); },
    async removeSetting(k) { settings.delete(k); },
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
    config: { allowedOrigins: [ORIGIN], cronSecret: 'c'.repeat(64), paypal: { env: 'sandbox', clientId: 'client-id-de-prueba-123' } },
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
const pay = (d, reference, plan, children = 1, over = {}) => {   // plan: 'full' o cantidad de meses
  const months = plan === 'full' ? undefined : plan;
  const id = plan === 'full' ? 'full' : 'month';
  const q = quote(id, children, floridaDate(d.now()), { months }) || { dueTodayCents: 1, totalCents: 1 };
  return run(handleCreate, { reference, plan: id, months, accepted: true, termsAccepted: true, termsVersion: TERMS_VERSION, quoted: { dueTodayCents: q.dueTodayCents, totalCents: q.totalCents }, ...over }, d);
};
const confirm = (d, reference) => run(handleConfirm, { reference }, d);
const start = async (d, plan, body = form()) => { const f = await submit(d, body); return pay(d, f.reference, plan, body.children.length); };
let ev = 0;
const hook = async (d, event_type, resource, id = `WH-${ev += 1}`) => (await handleWebhook(post({ id, event_type, resource }), d)).status;
const cron = async (d) => (await handleReconcile(new Request(ORIGIN, { headers: { authorization: `Bearer ${'c'.repeat(64)}` } }), d)).json();
const approveSub = (d, id, value = '177.91') => { const s = d.paypal.subs.get(id); s.status = 'ACTIVE'; s.tx.push({ id: `TX${id.slice(-8)}${s.tx.length}`, status: 'COMPLETED', time: `2026-12-2${3 + s.tx.length}`, value, currency: 'USD' }); return s; };

/* ------------------------------------------------------------------ precios */

test('precios: temporada 399 + tax de la camiseta; mensual 130 y la camiseta en el primer pago', () => {
  const full = quote('full', 1, TODAY);
  assert.deepEqual([full.dueTodayCents, full.totalCents, full.taxCents, full.installmentCount, full.jerseys], [40192, 40192, 292, 0, 1]);
  const one = quote('month', 1, TODAY);
  assert.deepEqual([one.dueTodayCents, one.totalCents, one.taxCents, one.installmentCount], [17791, 17791, 292, 0]);
  const four = quote('month', 1, TODAY, { months: 4 });
  assert.deepEqual([four.dueTodayCents, four.installmentCents, four.installmentCount, four.totalCents], [17791, 13000, 3, 56791]);
  assert.deepEqual(four.installmentDates, ['2027-02-11', '2027-03-11', '2027-04-11']);
  assert.equal(quote('month', 1, TODAY, { jerseys: 0 }).totalCents, 13000);   // ya la tenía
  for (const months of [0, 5, 1.5, '2', -1]) assert.equal(quote('month', 1, TODAY, { months }), null);
});

test('precios: cada chico paga el precio completo', () => {
  assert.equal(quote('full', 2, TODAY).totalCents, 2 * 39900 + 585);
  const q = quote('month', 3, TODAY, { months: 2 });
  assert.equal(q.installmentCents, 3 * 13000);
  assert.equal(q.totalCents, 2 * 39000 + 3 * 4499 + 877);
});

test('fechas: todos los plazos empiezan el 11/1 y se vende hasta el 31/1', () => {
  assert.deepEqual([1, 2, 3, 4].map((m) => termCovered(m).to), ['2027-02-10', '2027-03-10', '2027-04-10', '2027-05-10']);
  assert.deepEqual(quote('month', 1, '2027-01-31', { months: 2 }).installmentDates, ['2027-02-11']);
  assert.ok(isOpen('2027-01-31') && !isOpen('2027-02-01') && !isOpen('2026-11-30'));
  assert.equal(quote('full', 0, TODAY), null);
  assert.equal(quote('full', PROGRAM.maxChildren + 1, TODAY), null);
});

test('fechas: se deciden con la hora de Florida', () => {
  assert.equal(floridaDate(Date.parse('2027-02-01T03:00:00Z')), '2027-01-31');
});

test('autorización: texto del abogado, con montos y fechas de lo elegido', () => {
  assert.equal(authorizationText(quote('full', 1, TODAY)), 'I authorize Ebenezer Partnership LLC, solely as collection agent for Ebenezer Sports Academy LLC, to charge my selected payment method $401.92 today for the January 11 - May 10, 2027 season. This total includes the $399 season price, which includes one required training jersey, plus $2.92 in sales tax on that jersey. This is a one-time payment. It does not authorize any future charges, including for the separately purchased game jersey. Enrollment does not renew automatically.');
  assert.equal(authorizationText(quote('month', 1, TODAY)), 'I authorize Ebenezer Partnership LLC, solely as collection agent for Ebenezer Sports Academy LLC, to charge my selected payment method $177.91 today for enrollment from January 11 through February 10, 2027. This includes $130 for tuition, $44.99 for one required training jersey, and $2.92 in sales tax on the training jersey. This is a one-time payment and does not authorize any future charges, including for the separate game jersey. Enrollment does not renew automatically.');
  assert.equal(authorizationText(quote('month', 1, TODAY, { months: 3 })), 'I agree to pay $177.91 today, which includes $130 for my first month’s tuition, $44.99 for one required training jersey, and $2.92 in sales tax on the jersey. I authorize Ebenezer Partnership LLC, solely as collection agent for Ebenezer Sports Academy LLC, to charge my selected payment method $130 on February 11, 2027, and $130 on March 11, 2027, for the remaining tuition for the 3 months I selected (January 11, 2027 through April 10, 2027). I understand that if I voluntarily withdraw, the remaining tuition for those months is still due, except as required by law. Automatic tuition payments end after the last listed charge. Enrollment does not renew automatically. This authorization does not cover the separate game jersey purchase.');
  assert.match(authorizationText(quote('month', 1, TODAY, { months: 2 })), /charge my selected payment method \$130 on February 11, 2027, for the remaining/);
  assert.match(authorizationText(quote('month', 1, TODAY, { months: 4 })), /\$130 on February 11, 2027, \$130 on March 11, 2027, and \$130 on April 11, 2027, for/);
  assert.match(authorizationText(quote('month', 2, TODAY, { months: 2 })), /\$355.83 today, which includes \$260 .* 2 required training jerseys, and \$5.85/);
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
  assert.throws(bad({ consent: { ...form().consent, parentOrGuardian: false } }), ValidationError);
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
  assert.equal(loadConfig(base).mailer, null);
  assert.throws(bad({ PAYPAL_ENV: 'live' }), /RESEND_API_KEY/);                // sin el correo obligatorio no se cobra en vivo
  assert.equal(loadConfig({ ...base, PAYPAL_ENV: 'live', RESEND_API_KEY: 'k' }).mailer.test, false);
  assert.deepEqual(loadConfig({ ...base, VERCEL_ENV: 'preview', VERCEL_BRANCH_URL: 'x-git-vivenu.vercel.app' }).allowedOrigins, [ORIGIN, 'https://x-git-vivenu.vercel.app']);
  assert.equal(loadConfig({ ...base, AC_API_URL: 'https://a.api-us1.com/', AC_API_KEY: 'k' }).activeCampaign.test, true);
});

/* ------------------------------------------------------------------ formulario -> pago */

test('formulario: guarda, manda a ActiveCampaign y no devuelve datos personales', async () => {
  const d = setup();
  const out = await submit(d);
  assert.equal(out.status, 200);
  assert.deepEqual(Object.keys(out).sort(), ['jerseysOwned', 'ok', 'reference', 'status']);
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
  assert.equal(d.paypal.orders.get(p.paypalId).value, '401.92');
  assert.match(d.db.regs.get(p.reference).consent.payment, /one-time payment/);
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
  const b = await pay(d, a.reference, 4);
  assert.equal(b.status, 200);
  assert.notEqual(a.reference, b.reference);
  assert.equal(d.db.regs.get(a.reference).total_cents, 40192);
  assert.equal(d.db.regs.get(b.reference).installment_count, 3);
});

/* ------------------------------------------------------------------ mensual */

test('mensual de 4: 130 + camiseta hoy, tres de 130 y termina', async () => {
  const d = setup();
  const p = await start(d, 4);
  const { args } = d.paypal.subs.get(p.paypalId);
  assert.deepEqual([args.enrollmentCents, args.installmentCents, args.count, args.firstDate], [17791, 13000, 3, '2027-02-11']);
  assert.equal((await confirm(d, p.reference)).state, 'processing');
  d.paypal.subs.get(p.paypalId).status = 'ACTIVE';
  assert.equal((await confirm(d, p.reference)).state, 'processing');        // aprobada, pero la matrícula todavía no entró
  approveSub(d, p.paypalId);
  assert.equal((await confirm(d, p.reference)).state, 'enrolled');
  const reg = d.db.regs.get(p.reference);
  assert.deepEqual([reg.status, reg.paid_cents], ['active', 17791]);

  const sale = (id) => ({ id, billing_agreement_id: p.paypalId, amount: { total: '130.00', currency: 'USD' } });
  await hook(d, 'PAYMENT.SALE.COMPLETED', sale('SALE1'));
  await hook(d, 'PAYMENT.SALE.COMPLETED', sale('SALE1'));                   // PayPal repite avisos: no suma dos veces
  assert.deepEqual([reg.status, reg.paid_cents], ['active', 30791]);
  await hook(d, 'PAYMENT.SALE.COMPLETED', sale('SALE2'));
  await hook(d, 'PAYMENT.SALE.COMPLETED', sale('SALE3'));
  assert.deepEqual([reg.status, reg.paid_cents], ['paid', 56791]);
  assert.deepEqual(d.synced.map((s) => s.status), ['pending', 'active', 'active', 'active', 'paid']);
});

test('mensual: el plan de PayPal se crea una sola vez', async () => {
  const d = setup();
  await start(d, 4);
  await start(d, 4, form({ parent: { ...form().parent, email: 'otro@example.com' } }));
  assert.equal(d.paypal.plans, 1);
});

test('mensual: el aviso de la matrícula llega antes que la lista de PayPal', async () => {
  const d = setup();
  const p = await start(d, 4);
  await hook(d, 'PAYMENT.SALE.COMPLETED', { id: 'FEE1', billing_agreement_id: p.paypalId, amount: { total: '177.91', currency: 'USD' } });
  assert.equal((await confirm(d, p.reference)).state, 'enrolled');
});

test('mensual: falla una -> past_due y avisa a AC; si después se cobra, vuelve', async () => {
  const d = setup();
  const p = await start(d, 4);
  approveSub(d, p.paypalId); await confirm(d, p.reference);
  const reg = d.db.regs.get(p.reference);
  await hook(d, 'BILLING.SUBSCRIPTION.PAYMENT.FAILED', { id: p.paypalId });
  assert.equal(reg.status, 'past_due');
  assert.equal(d.synced.at(-1).status, 'past_due');
  await hook(d, 'PAYMENT.SALE.COMPLETED', { id: 'S9', billing_agreement_id: p.paypalId, amount: { total: '130.00', currency: 'USD' } });
  assert.equal(reg.status, 'active');
});

test('mensual: matrícula rechazada -> no inscripto; cancelar a mitad -> cancelled', async () => {
  const d = setup();
  const p = await start(d, 4);
  d.paypal.subs.get(p.paypalId).status = 'CANCELLED';
  assert.equal((await confirm(d, p.reference)).state, 'not_paid');
  const q = await pay(d, p.reference, 4);
  approveSub(d, q.paypalId); await confirm(d, q.reference);
  d.paypal.subs.get(q.paypalId).status = 'CANCELLED';
  await hook(d, 'BILLING.SUBSCRIPTION.CANCELLED', { id: q.paypalId });
  assert.equal(d.db.regs.get(q.reference).status, 'cancelled');
});

test('camiseta: siempre se cobra la primera vez, y al que ya la tiene no se le cobra de nuevo', async () => {
  const d = setup();
  const p = await start(d, 1);
  assert.equal(d.paypal.orders.get(p.paypalId).value, '177.91');              // un mes: pago único, no suscripción
  assert.equal(d.paypal.subs.size, 0);
  d.paypal.orders.get(p.paypalId).status = 'APPROVED';
  const out = await confirm(d, p.reference);
  assert.deepEqual([out.state, out.jerseys, d.db.regs.get(p.reference).status], ['enrolled', 1, 'paid']);

  const again = await submit(d);                                             // mismo mes: no se paga dos veces
  assert.equal(again.code, 'ALREADY_ENROLLED');
  assert.match(again.message, /until February 10, 2027/);
  Object.assign(d.db.regs.get(p.reference), { status: 'cancelled' });       // dejó, y vuelve con un hermano nuevo
  const f = await submit(d, form({ children: [kid(), kid({ firstName: 'Mia' })] }));
  assert.deepEqual([f.status, f.jerseysOwned], [200, 1]);
  assert.equal((await pay(d, f.reference, 1, 2)).code, 'PRICE_CHANGED');      // la página no puede mostrar dos camisetas
  const q = quote('month', 2, TODAY, { jerseys: 1 });
  const r = await pay(d, f.reference, 1, 2, { quoted: { dueTodayCents: q.dueTodayCents, totalCents: q.totalCents } });
  assert.equal(d.paypal.orders.get(r.paypalId).value, '307.91');
  assert.deepEqual(d.db.regs.get(r.reference).children.map((c) => c.jersey), [false, true]);
});

test('mensual: el servidor no acepta meses de más ni cuotas del programa', async () => {
  const d = setup();
  const f = await submit(d);
  assert.equal((await pay(d, f.reference, 5)).code, 'PLAN_UNAVAILABLE');
  assert.equal((await pay(d, f.reference, 1, 1, { months: 0 })).status, 400);
  assert.equal((await pay(d, f.reference, 1, 1, { plan: 'installments' })).status, 400);
  assert.equal((await pay(d, f.reference, 2, 1, { months: 1 })).code, 'PRICE_CHANGED');
});

test('WhatsApp: el link sale solo cuando ya pagó', async () => {
  const d = setup();
  d.config.whatsappUrl = 'https://wa.me/17725550100';
  const p = await start(d, 'full');
  assert.equal((await confirm(d, p.reference)).whatsappUrl, null);
  d.paypal.orders.get(p.paypalId).status = 'APPROVED';
  assert.equal((await confirm(d, p.reference)).whatsappUrl, 'https://wa.me/17725550100');
});

test('datos que pide el deslinde: relación, dirección, ciudad y estado', () => {
  for (const over of [{ relationship: 'Uncle' }, { relationship: undefined }, { address: '' }, { city: '' }, { state: 'Florida' }]) {
    assert.throws(() => validateRegistration(form({ parent: { ...form().parent, ...over } }), { today: TODAY }), ValidationError);
  }
});

test('datos médicos: opcionales', () => {
  const check = (over) => validateRegistration(form(over), { today: TODAY });
  assert.equal(check({}).children[0].medical, null);
  assert.equal(check({ children: [kid({ medical: ' Asthma ' })] }).children[0].medical, 'Asthma');
  assert.throws(() => check({ children: [kid({ medical: 'x'.repeat(501) })] }), /too long/);
});

test('deslinde: hay que firmarlo para seguir, y queda constancia por cada chico', async () => {
  const d = setup();
  const consent = form().consent;
  for (const over of [{ waiver: false }, { waiver: undefined }, { waiverVersion: 'vieja' }]) {
    assert.equal((await submit(d, form({ consent: { ...consent, ...over } }))).status, 400);
  }
  assert.equal(d.db.regs.size, 0);
  const f = await submit(d, form({ children: [kid(), kid({ firstName: 'Mia' })] }));
  const w = d.db.regs.get(f.reference).consent.waiver;
  assert.deepEqual(w.participants.map((x) => [x.name, x.birthDate, x.age]), [['Leo Pérez', '2018-05-10', 8], ['Mia Pérez', '2018-05-10', 8]]);
  const contact = { address: '1 Main St', city: 'Port St. Lucie', state: 'FL', zip: '34986', phone: '7725550100', email: 'ana.perez@example.com' };
  assert.deepEqual(w.guardian, { name: 'Ana Pérez', relationship: 'Mother', ...contact });
  for (const x of w.participants) assert.deepEqual({ ...x, ...contact }, x);   // todo lo que pide el documento, por chico
  assert.deepEqual([w.version, w.ip, w.guardian.name], [WAIVER_VERSION, '1.2.3.4', 'Ana Pérez']);
  assert.equal(d.db.settings.get(w.textKey), LEGAL.waiver.text);              // queda el texto exacto que se firmó
  assert.match(LEGAL.waiver.text, /EVEN IF EBENEZER SPORTS ACADEMY LLC.*USES REASONABLE CARE/);
  for (const text of WAIVER_NOTICE) assert.equal(text, text.toUpperCase());
});

test('términos y autorización: son dos aceptaciones, y sin alguna no se paga', async () => {
  const d = setup();
  const f = await submit(d);
  for (const over of [{ termsAccepted: false }, { termsAccepted: undefined }, { termsVersion: 'vieja' }, { accepted: false }]) {
    assert.equal((await pay(d, f.reference, 2, 1, over)).status, 400);
  }
  assert.equal(d.paypal.subs.size, 0);
  const p = await pay(d, f.reference, 2);
  const { terms, payment } = d.db.regs.get(p.reference).consent;
  assert.equal(terms.version, TERMS_VERSION);
  assert.equal(d.db.settings.get(terms.textKey), LEGAL.terms.text);
  assert.match(LEGAL.terms.text, /Full season - pay upfront \| \$399 before applicable sales tax/);
  assert.equal(payment, authorizationText(quote('month', 1, TODAY, { months: 2 })));
});

test('correo de confirmación: le llega una vez a todo el que paga, con el texto aceptado', async () => {
  const sent = [];
  const mailer = { fail: false, async send(to, mail) { if (this.fail) throw new Error('caído'); sent.push(mail.build(ORIGIN)); return 'mail-1'; } };
  const d = setup({ mailer });
  for (const plan of ['full', 1]) {
    const p = await start(d, plan, form({ parent: { ...form().parent, email: `x${plan}@example.com` } }));
    d.paypal.orders.get(p.paypalId).status = 'APPROVED';
    assert.equal((await confirm(d, p.reference)).state, 'enrolled');
  }
  const [full, one] = sent.splice(0);
  assert.equal(full.subject, 'Soccer School registration confirmed - Full season');
  assert.match(full.text, /January 11 through May 10, 2027[\s\S]*\$401.92 - \$399 for the full season, including one required training jersey, and \$2.92 in sales tax on the jersey\.[\s\S]*None\. This was a one-time payment\.[\s\S]*I authorize Ebenezer/);
  assert.equal(one.subject, 'Soccer School registration confirmed - 1 month');
  assert.match(one.text, /January 11 through February 10, 2027[\s\S]*\$177.91 - \$130 for 1 month of tuition, \$44.99 for one required training jersey[\s\S]*None\. This was a one-time payment\./);
  const p = await start(d, 3);
  assert.equal(sent.length, 0);                                             // todavía no pagó
  mailer.fail = true;
  approveSub(d, p.paypalId);
  assert.equal((await confirm(d, p.reference)).state, 'enrolled');          // si el correo falla, la inscripción sigue
  assert.equal(sent.length, 0);
  mailer.fail = false;
  assert.equal((await cron(d)).emails, 1);                                  // y el cron lo manda
  assert.equal((await cron(d)).emails, 0);
  const { subject, text, html } = sent[0];
  const { consent } = d.db.regs.get(p.reference);
  assert.equal(subject, 'Soccer School registration confirmed - 3 months');
  assert.ok(text.includes(consent.payment));
  assert.ok(text.indexOf('Welcome aboard!') < text.indexOf('Your Port St. Lucie SC Soccer School registration is confirmed'));   // la bienvenida va antes de lo legal
  assert.match(html, /Leo[^<]*<\/td><td[^>]*>Size /);
  assert.match(text, /January 11 through April 10, 2027[\s\S]*\$177.91 - \$130 for first-month tuition[\s\S]*February 11, 2027: \$130\n\nMarch 11, 2027: \$130\n\nNo further automatic tuition payments are scheduled after March 11\./);
});

test('correo: Resend, con clave que evita el duplicado y sin HTML ajeno', async () => {
  const calls = [];
  const send = (res) => createMailer({ apiKey: 'k', from: 'A <a@b.co>', test: true, siteUrl: ORIGIN, fetchImpl: async (url, init) => { calls.push({ url, headers: init.headers, body: JSON.parse(init.body) }); return res(); } });
  const q = quote('month', 1, TODAY, { months: 2 });
  const reg = { id: 'r1', status: 'active', parent_first_name: '<b>Ana', children: [{ firstName: 'Leo', lastName: 'P', size: 'Youth M', jersey: true }], consent: { quote: q, payment: authorizationText(q) } };
  const [mail] = dueEmails(reg, Date.parse('2026-12-23T15:00:00Z'));
  assert.equal(await send(() => Response.json({ id: 'm1' })).send('a@b.co', mail), 'm1');
  assert.equal(calls[0].headers['Idempotency-Key'], 'authorization_email:r1');
  assert.equal(calls[0].body.subject, '[TEST] Soccer School registration confirmed - 2 months');
  assert.equal(calls[0].body.reply_to, 'youth@portstluciesc.com');
  assert.ok(calls[0].body.html.includes(`${ORIGIN}/assets/email-header.jpg`) && calls[0].body.html.includes(`${ORIGIN}/assets/email-crest.png`) && calls[0].body.html.includes('Copy of the payment authorization'));
  assert.ok(calls[0].body.html.includes('&lt;b&gt;Ana') && !calls[0].body.html.includes('<b>Ana'));
  await assert.rejects(send(() => Response.json({ message: 'x' }, { status: 403 })).send('a@b.co', mail), /Resend 403/);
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
  await hook(d, 'PAYMENT.CAPTURE.REFUNDED', { id: 'REF1', amount: { value: '401.92' }, links: [{ rel: 'up', href: `https://api-m.paypal.com/v2/payments/captures/${cap}` }] });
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
  assert.equal(body.plan.payment_preferences.auto_bill_outstanding, false);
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
  const reg = { id: 'ref', status: 'active', plan: 'month', paid_cents: 10000, total_cents: 27000, parent_email: 'a@b.co', parent_first_name: 'Ana', parent_last_name: 'P', parent_phone: '772', zip: '34986', children: [kid({ medical: 'Asthma' })] };
  const kids = Array.from({ length: 5 }, (_, i) => kid({ firstName: `Kid${i}`, medical: 'Asthma' }));
  await ac.sync(reg, kids);
  const sync = calls.find((c) => c.path === 'contact/sync').body.contact;
  assert.equal(sync.email, 'a@b.co');
  assert.equal(sync.fieldValues.length, AC_FIELDS.length - 1);
  assert.deepEqual(missing, ['SCHOOL_CHILD_5_SIZE']);                       // falta en AC: avisa, no rompe
  assert.match(calls.find((c) => c.path === 'notes').body.note.note, /Paid \$100 of \$270[\s\S]*Leo Pérez, born 05\/10\/2018, Boy, size Youth M/);
  assert.equal(calls.find((c) => c.path === 'tags').body.tag.tag, 'TEST - Soccer School 2027 - Enrolled');
  assert.equal(calls.at(-1).path, 'contactTags');
  assert.equal(contactFields(reg, kids).SCHOOL_BALANCE, '$170');
  const signed = { ...reg, consent: { waiver: { guardian: { relationship: 'Mother', address: '1 Main St', city: 'Stuart', state: 'FL', zip: '34994' } } } };
  assert.equal(contactFields(signed, kids).SCHOOL_ADDRESS, '1 Main St, Stuart, FL 34994');
  const sent = JSON.stringify(calls);
  assert.ok(!sent.includes('Asthma'));                                     // lo médico no sale de Supabase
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

test('dos pestañas: si el chico ya se pagó con otra orden, la segunda no se cobra', async () => {
  const d = setup();
  const a = await start(d, 'full');
  const b = await start(d, 'full');
  for (const p of [a, b]) d.paypal.orders.get(p.paypalId).status = 'APPROVED';
  assert.equal((await confirm(d, a.reference)).state, 'enrolled');
  assert.equal((await confirm(d, b.reference)).state, 'not_paid');
  assert.equal(d.paypal.captures, 1);
});

test('cron: una inscripción con error va al final de la cola y corta antes de que se acabe el tiempo', async () => {
  const d = setup();
  const p = await start(d, 3);
  approveSub(d, p.paypalId);
  await confirm(d, p.reference);
  d.paypal.down = true;
  const touched = [];
  d.db.touch = async (id) => { touched.push(id); };
  d.db.listUnsettled = async () => [d.db.regs.get(p.reference)];
  assert.equal((await cron(d)).errors, 1);
  assert.deepEqual(touched, [p.reference]);
  let t = d.now();
  d.now = () => (t += 41_000);
  assert.equal((await cron(d)).checked, 0);
});

test('base: las pruebas de sandbox no se mezclan con las reales, y los errores no llevan datos de la familia', async () => {
  const calls = [];
  const db = createDb({ url: 'https://x.supabase.co', serviceKey: 'k', program: 'p-test', fetchImpl: async (url, init) => { calls.push({ url, body: init.body }); return new Response('[]'); } });
  await db.insertRegistration({ program: 'otro', zip: '34986' });
  assert.equal(JSON.parse(calls[0].body).program, 'p-test');
  calls.length = 0;
  await db.listEnrolled('a@b.co'); await db.listUnsettled('2026'); await db.listAbandoned('2026'); await db.listUnsynced(); await db.countProgramChildren();
  assert.ok(calls.every((c) => c.url.includes('?program=eq.p-test&')));
  const failing = createDb({ url: 'https://x.supabase.co', serviceKey: 'k', program: 'p', fetchImpl: async () => Response.json({ code: '23514', message: 'violates check', details: 'Failing row contains (Leo, ana@example.com)' }, { status: 400 }) });
  await assert.rejects(failing.getSetting('x'), (e) => /23514 violates check/.test(e.message) && !/Leo|ana@/.test(e.message));
});

test('readUtms: solo claves utm_*, recortadas y sin vacías', () => {
  assert.deepEqual(readUtms('?utm_source=instagram&utm_medium=%20paid%20&utm_campaign=&gclid=123'), { utm_source: 'instagram', utm_medium: 'paid' });
  assert.equal(readUtms(`?utm_term=${'x'.repeat(300)}`).utm_term.length, 200);
});

test('ActiveCampaign: la página y el webhook a la vez avisan una sola vez; si se corta, lo manda el cron', async () => {
  const sent = [];
  let fail = true;
  const activeCampaign = { async sync(reg) { await new Promise((r) => setTimeout(r, 5)); if (reg.status === 'paid') { sent.push(reg.id); if (fail) throw new Error('caído'); } } };
  const d = setup({ activeCampaign });
  const p = await start(d, 'full');
  d.paypal.orders.get(p.paypalId).status = 'APPROVED';
  await Promise.all([confirm(d, p.reference), hook(d, 'PAYMENT.CAPTURE.COMPLETED', { supplementary_data: { related_ids: { order_id: p.paypalId } } })]);
  assert.equal(sent.length, 1);
  fail = false;
  await cron(d);
  assert.equal(sent.length, 2);
  assert.equal(d.db.regs.get(p.reference).ac_synced_status, 'paid_40192');
});

test('ActiveCampaign: el contacto lleva el plan con los meses y las constancias', async () => {
  const d = setup();
  const p = await start(d, 3);
  const out = contactFields(d.db.regs.get(p.reference), []);
  assert.equal(out.SCHOOL_PLAN, 'Monthly, 3 months');
  assert.equal(out.SCHOOL_WAIVER, `12/23/2026, version ${WAIVER_VERSION}`);
  assert.equal(out.SCHOOL_TERMS, `12/23/2026, version ${TERMS_VERSION}`);
  assert.ok(!JSON.stringify(out).includes('medical'));
});

test('correos de los cobros mensuales: aviso antes, recibo después, cobro fallido y fin, una vez cada uno', async () => {
  const sent = [];
  const d = setup({ mailer: { async send(to, mail) { sent.push(mail.build(ORIGIN)); return 'm'; } } });
  const p = await start(d, 3);
  approveSub(d, p.paypalId);
  await confirm(d, p.reference);
  const at = (iso) => d.advance(Date.parse(`${iso}T15:00:00Z`) - d.now());
  const sale = (id) => hook(d, 'PAYMENT.SALE.COMPLETED', { id, billing_agreement_id: p.paypalId, amount: { total: '130.00', currency: 'USD' } });
  const run = async () => { sent.length = 0; await cron(d); await cron(d); return sent.map((m) => m.subject); };
  sent.length = 0;

  at('2027-01-27'); assert.deepEqual(await run(), []);
  at('2027-01-28'); assert.deepEqual(await run(), ['Upcoming Soccer School payment - February 11, 2027']);
  assert.match(sent[0].text, /February 11, 2027 \$130\n\nYour first payment of \$177\.91 also included the training jersey and its sales tax\. This one is for tuition only\./);
  at('2027-02-11'); await sale('S1'); await sale('S1');
  assert.deepEqual(sent.slice(1).map((m) => m.subject), ['Soccer School payment received - February 2027']);
  assert.match(sent[1].text, /Payment 2 of 3 \$130\n\nNext automatic tuition payment: \$130 on March 11, 2027\./);
  assert.equal(d.synced.at(-1).status, 'active');
  assert.equal(d.synced.length, 3);                                         // formulario, primer pago y este

  at('2027-03-11'); sent.length = 0;
  await hook(d, 'BILLING.SUBSCRIPTION.PAYMENT.FAILED', { id: p.paypalId });
  await hook(d, 'BILLING.SUBSCRIPTION.PAYMENT.FAILED', { id: p.paypalId });
  assert.deepEqual(sent.map((m) => m.subject), ['Action needed: Soccer School payment not completed']);
  assert.match(sent[0].text, /March 11, 2027 \$130/);
  sent.length = 0; await sale('S2');
  assert.match(sent[0].text, /Payment 3 of 3 \$130\n\nThis was your last payment\.[\s\S]*through April 10, 2027/);
  at('2027-04-04'); assert.deepEqual(await run(), []);
  at('2027-04-05'); assert.deepEqual(await run(), ['Your Soccer School enrollment ends on April 10, 2027']);
  at('2027-04-12'); assert.deepEqual(await run(), []);
});

test('aviso de cobro: al que se acaba de anotar no se le repite, y la temporada completa no recibe avisos', () => {
  const q = quote('month', 1, '2027-01-31', { months: 2 });
  const reg = { id: 'r', status: 'active', plan: 'month', created_at: '2027-01-31T15:00:00Z', amount_cents: q.dueTodayCents, paid_cents: q.dueTodayCents, installment_cents: q.installmentCents, installment_count: 1, children: [], consent: { quote: q, payment: 'x' } };
  const keys = (r, iso) => dueEmails(r, Date.parse(iso)).map((m) => m.key.split(':')[1]);
  assert.deepEqual(keys(reg, '2027-02-01T15:00:00Z'), ['r']);
  assert.deepEqual(keys(reg, '2027-02-04T15:00:00Z'), ['r', 'reminder-1']);
  const f = quote('full', 1, TODAY);
  assert.deepEqual(keys({ ...reg, status: 'paid', plan: 'full', installment_count: 0, consent: { quote: f, payment: 'x' } }, '2027-05-08T15:00:00Z'), ['r']);
});

test('recordatorio al que no pagó: uno solo por mail, y nunca al que pagó o tiene un pago en proceso', async () => {
  const sent = [];
  const d = setup({ mailer: { async send(to, mail) { const m = mail.build(ORIGIN); if (/not complete/.test(m.subject)) sent.push({ to, ...m }); return 'm'; } } });
  const by = (email) => { const f = form(); return { ...f, parent: { ...f.parent, email } }; };
  const day = async (n = 1) => { sent.length = 0; d.advance(n * 86_400_000); const out = await cron(d); assert.equal(out.errors, 0); return sent.map((m) => m.to).sort(); };

  await submit(d, by('form@x.co'));                                         // solo el formulario
  await start(d, 'full', by('window@x.co'));                                // abrió PayPal y cerró
  await start(d, 2, by('sub@x.co'));                                        // lo mismo, en el mensual
  const paid = await start(d, 2, by('paid@x.co')); approveSub(d, paid.paypalId); await confirm(d, paid.reference);
  await submit(d, { ...by('paid@x.co'), children: [kid({ firstName: 'Mia' })] });   // ya pagó uno y dejó otro a medias
  const slow = await start(d, 'full', by('slow@x.co'));                     // pago en revisión de PayPal
  d.paypal.captureStatus = 'PENDING'; d.paypal.orders.get(slow.paypalId).status = 'APPROVED'; await confirm(d, slow.reference);

  sent.length = 0; d.advance(3_600_000); await cron(d); assert.equal(sent.length, 0);   // recién lo dejó
  assert.deepEqual(await day(), ['form@x.co', 'sub@x.co', 'window@x.co']);
  assert.match(sent[0].text, /COMPLETE REGISTRATION: https?:\/\/\S+\/register/);
  assert.match(sent[0].text, /900 SE Federal Highway/);
  assert.match(sent[0].html, /href="[^"]+\/register"/);
  assert.deepEqual(await day(), []);
  await submit(d, by('form@x.co'));                                         // empieza de nuevo y tampoco paga
  assert.deepEqual(await day(2), []);

  await submit(d, by('late@x.co'));
  d.paypal.down = true; await start(d, 'full', by('down@x.co')).catch(() => {});
  sent.length = 0; d.advance(86_400_000); await cron(d); assert.deepEqual(sent.map((m) => m.to), ['late@x.co']);   // sin PayPal no se sabe si pagó
  d.paypal.down = false;
  d.advance(Date.parse('2027-01-31T15:00:00Z') - d.now()); await submit(d, by('closed@x.co'));
  assert.deepEqual(await day(2), []);                                       // cerró la inscripción
});

test('base: a quién se le recuerda sale del mismo programa y de los que no pagaron', async () => {
  const urls = [];
  const db = createDb({ url: 'https://x.supabase.co', serviceKey: 'k', program: 'p-test', fetchImpl: async (url) => { urls.push(decodeURIComponent(url)); return Response.json([{ parent_email: 'a@b.co' }]); } });
  await db.listUnpaid('2026-12-20T00:00:00.000Z');
  assert.ok((await db.listPaidEmails()).has('a@b.co'));
  assert.ok(urls.every((u) => u.includes('program=eq.p-test')));
  assert.match(urls[0], /status=in\.\(pending,expired,failed\)&created_at=gte\.2026-12-20/);
  assert.match(urls[1], /status=not\.in\.\(pending,expired,failed\)/);
});

test('recordatorio: una sola vez, aunque empiece de nuevo, falle la base o corran dos tareas a la vez', async () => {
  let fail = null; let sent = 0;
  const d = setup({ mailer: { async send() { if (fail) throw fail; sent += 1; return 'm'; } } });
  const day = (n = 1) => d.advance(n * 86_400_000);
  await submit(d); day();

  fail = Object.assign(new Error('Resend 429'), { status: 429 });           // Resend lo rechazó: no salió, se reintenta
  await cron(d); assert.equal(sent, 0);
  fail = null;
  await Promise.all([cron(d), cron(d)]); assert.equal(sent, 1);             // el cron y el botón Run juntos
  for (const n of [1, 1, 5]) { day(n); await cron(d); }
  assert.equal(sent, 1);
  day(14); await submit(d); day(2); await cron(d); assert.equal(sent, 1);   // otro formulario, semanas después

  const other = form(); other.parent = { ...other.parent, email: 'otro@x.co' };
  await submit(d, other); day();
  fail = new Error('timeout'); await cron(d); fail = null;                  // no se sabe si salió: no se arriesga
  day(); await cron(d); assert.equal(sent, 1);
});
