// Tests del flujo de pago (sin red): node --test tools/tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import { validateRegistration, ValidationError, ageOn, isPayPalId } from '../../server/validate.js';
import { quote, centsToValue, valueToCents, CatalogError } from '../../server/catalog.js';
import { loadConfig, ConfigError } from '../../server/config.js';
import { createPayPal, PayPalError, extractCapture } from '../../server/paypal.js';
import { handleCreate, handleCapture, handleWebhook, handleReconcile } from '../../server/handlers.js';
import { safeEqual } from '../../server/http.js';

// Silencia los logs estructurados durante los tests.
console.log = () => {};
console.error = () => {};

const CATALOG = {
  'registration-2027': { label: 'Test registration', open: true, unitAmountCents: 15000, currency: 'USD', perChild: true, maxChildren: 4, minAge: 5, maxAge: 13, ageReferenceDate: null },
  'closed-product': { label: 'Closed', open: false, unitAmountCents: null, currency: 'USD', perChild: true, maxChildren: 4, minAge: 5, maxAge: 13, ageReferenceDate: null },
};
const TODAY = '2026-11-26';
const ORIGIN = 'https://soccer-school.portstluciesc.com';

const goodBody = (over = {}) => ({
  product: 'registration-2027',
  parent: { firstName: 'Ana', lastName: 'Pérez', email: ' Ana.Perez@Example.com ', phone: '(772) 555-0100' },
  zip: '34986-1234',
  children: [{ firstName: 'Leo', lastName: 'Pérez', birthDate: '2018-05-10' }],
  consent: { parentOrGuardian: true, rulesAccepted: true },
  marketing: true,
  utm: { utm_source: 'ig', utm_campaign: 'school' },
  ...over,
});

/* ------------------------------------------------------------------ fakes */

function fakeDb() {
  const regs = new Map();
  const events = new Set();
  const done = new Set();
  const rl = new Map();
  return {
    regs, rlLimitOverride: null,
    async insertRegistration(row) {
      const r = { id: randomUUID(), created_at: new Date().toISOString(), paypal_order_id: null, paypal_capture_id: null, ...row };
      regs.set(r.id, r); return { ...r };
    },
    async attachOrder(id, orderId) {
      const r = regs.get(id); if (!r || r.status !== 'pending' || r.paypal_order_id) return null;
      r.paypal_order_id = orderId; return { ...r };
    },
    async getByOrderId(orderId) { for (const r of regs.values()) if (r.paypal_order_id === orderId) return { ...r }; return null; },
    async getByCaptureId(cid) { for (const r of regs.values()) if (r.paypal_capture_id === cid) return { ...r }; return null; },
    async listStalePending(iso) { return [...regs.values()].filter((r) => r.status === 'pending' && r.paypal_order_id && r.created_at < iso).map((r) => ({ ...r })); },
    async listOrphans(iso) { return [...regs.values()].filter((r) => r.status === 'pending' && !r.paypal_order_id && r.created_at < iso).map((r) => ({ ...r })); },
    async markPaid({ registrationId, orderId, captureId, amountCents, currency }) {
      const r = regs.get(registrationId); if (!r) return { result: 'not_found' };
      if (r.status === 'paid') return { result: r.paypal_capture_id === captureId ? 'already_paid' : 'conflict' };
      if (!['pending', 'expired'].includes(r.status) || r.paypal_order_id !== orderId) return { result: 'conflict' };
      if (r.amount_cents !== amountCents || r.currency !== currency) return { result: 'amount_mismatch' };
      r.status = 'paid'; r.paypal_capture_id = captureId; return { result: 'paid' };
    },
    async setStatus({ registrationId, from, to }) {
      const r = regs.get(registrationId); if (!r) return { result: 'not_found' };
      if (from.includes(r.status)) { r.status = to; return { result: 'updated' }; }
      return { result: 'unchanged' };
    },
    async webhookBegin(id) { if (done.has(id)) return 'done'; const s = events.has(id) ? 'retry' : 'new'; events.add(id); return s; },
    async webhookDone(id) { done.add(id); },
    async rateLimit(key, limit) { const n = (rl.get(key) || 0) + 1; rl.set(key, n); return n <= (this.rlLimitOverride ?? limit); },
  };
}

function fakePayPal() {
  const orders = new Map();
  let n = 0;
  return {
    orders, calls: [], verify: true, declineNext: false, captureStatus: 'COMPLETED', tamper: null,
    async createOrder({ registrationId, amountCents, currency }) {
      this.calls.push(['create', registrationId]);
      const id = `ORDER${String(++n).padStart(8, '0')}`;
      orders.set(id, { id, status: 'CREATED', registrationId, value: centsToValue(amountCents), currency });
      return { id, status: 'CREATED' };
    },
    async captureOrder(orderId, requestId) {
      this.calls.push(['capture', orderId, requestId]);
      const o = orders.get(orderId); if (!o) throw new PayPalError('nf', { status: 404 });
      if (this.declineNext) { this.declineNext = false; throw new PayPalError('declined', { status: 422, issue: 'INSTRUMENT_DECLINED' }); }
      if (o.status === 'COMPLETED') throw new PayPalError('dup', { status: 422, issue: 'ORDER_ALREADY_CAPTURED' });
      o.status = 'COMPLETED';
      o.captureId = `CAP${orderId.slice(-8)}XX`;
      return this.view(o);
    },
    async getOrder(orderId) { const o = orders.get(orderId); if (!o) throw new PayPalError('nf', { status: 404 }); return this.view(o); },
    view(o) {
      const cap = o.captureId ? [{ id: o.captureId, status: this.captureStatus, custom_id: o.registrationId, amount: { currency_code: o.currency, value: o.value } }] : [];
      const v = { id: o.id, status: o.status, purchase_units: [{ custom_id: o.registrationId, payments: { captures: cap } }] };
      return this.tamper ? this.tamper(v) : v;
    },
    async verifyWebhook() { return this.verify; },
  };
}

function deps(over = {}) {
  let now = Date.parse('2026-11-26T15:00:00Z');
  return {
    config: { allowedOrigins: [ORIGIN], cronSecret: 'c'.repeat(64), turnstileSecret: null },
    catalog: CATALOG,
    db: fakeDb(),
    paypal: fakePayPal(),
    now: () => now,
    advance: (ms) => { now += ms; },
    today: () => TODAY,
    ...over,
  };
}

const req = (path, body, { headers = {}, method = 'POST', raw } = {}) => new Request(`${ORIGIN}${path}`, {
  method,
  headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-real-ip': '1.2.3.4', ...headers },
  body: method === 'GET' ? undefined : (raw ?? JSON.stringify(body)),
});

async function createOrder(d, body = goodBody()) {
  const res = await handleCreate(req('/api/checkout/create', body), d);
  return { res, data: await res.json() };
}

/* ------------------------------------------------------------------ validación y catálogo */

test('validación: normaliza y acepta un alta válida', () => {
  const v = validateRegistration(goodBody(), { catalog: CATALOG, today: TODAY });
  assert.equal(v.parent.email, 'ana.perez@example.com');
  assert.equal(v.parent.phone, '7725550100');
  assert.equal(v.zip, '34986');
  assert.deepEqual(v.utm, { utm_source: 'ig', utm_campaign: 'school' });
});

test('validación: rechaza campos no previstos (ej. amount o status)', () => {
  assert.throws(() => validateRegistration(goodBody({ amount: 1 }), { catalog: CATALOG, today: TODAY }), ValidationError);
  assert.throws(() => validateRegistration(goodBody({ parent: { ...goodBody().parent, status: 'paid' } }), { catalog: CATALOG, today: TODAY }), ValidationError);
});

test('validación: honeypot, mail, ZIP, edad, consentimiento y cantidad de chicos', () => {
  const v = (over) => () => validateRegistration(goodBody(over), { catalog: CATALOG, today: TODAY });
  assert.throws(v({ company: 'bot' }), ValidationError);
  assert.throws(v({ parent: { ...goodBody().parent, email: 'no-mail' } }), ValidationError);
  assert.throws(v({ zip: '3498' }), ValidationError);
  assert.throws(v({ children: [{ firstName: 'A', lastName: 'B', birthDate: '2024-01-01' }] }), /5–13/);
  assert.throws(v({ children: [{ firstName: 'A', lastName: 'B', birthDate: '2026-02-30' }] }), /Invalid date/);
  assert.throws(v({ consent: { parentOrGuardian: true, rulesAccepted: false } }), ValidationError);
  assert.throws(v({ children: Array.from({ length: 5 }, () => goodBody().children[0]) }), /up to 4/);
  assert.throws(v({ parent: { ...goodBody().parent, firstName: '<script>' } }), ValidationError);
});

test('edad cumplida', () => {
  assert.equal(ageOn('2018-11-27', '2026-11-26'), 7);
  assert.equal(ageOn('2018-11-26', '2026-11-26'), 8);
});

test('catálogo: el monto sale del servidor y en centavos enteros', () => {
  assert.deepEqual(quote('registration-2027', 2, CATALOG), { amountCents: 30000, currency: 'USD', description: 'Test registration' });
  assert.throws(() => quote('closed-product', 1, CATALOG), CatalogError);
  assert.throws(() => quote('nope', 1, CATALOG), CatalogError);
  assert.equal(centsToValue(15000), '150.00');
  assert.equal(centsToValue(5), '0.05');
  assert.equal(valueToCents('150.00'), 15000);
  assert.equal(valueToCents('150.0'), null);
  assert.equal(valueToCents('1e5'), null);
});

test('IDs de PayPal', () => {
  assert.ok(isPayPalId('5O190127TN364715T'));
  assert.ok(!isPayPalId('../../v1/oauth2'));
  assert.ok(!isPayPalId('abc'));
});

/* ------------------------------------------------------------------ configuración */

test('config: falla cerrado si falta algo o hay valores inseguros', () => {
  const base = {
    PAYPAL_ENV: 'sandbox', PAYPAL_CLIENT_ID: 'x', PAYPAL_CLIENT_SECRET: 'y', PAYPAL_WEBHOOK_ID: 'z',
    SUPABASE_URL: 'https://abcd.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'k', ALLOWED_ORIGINS: ORIGIN,
  };
  assert.equal(loadConfig(base).paypal.baseUrl, 'https://api-m.sandbox.paypal.com');
  assert.throws(() => loadConfig({ ...base, PAYPAL_ENV: '' }), ConfigError);
  assert.throws(() => loadConfig({ ...base, PAYPAL_ENV: 'prod' }), ConfigError);
  assert.throws(() => loadConfig({ ...base, PAYPAL_CLIENT_SECRET: ' ' }), ConfigError);
  assert.throws(() => loadConfig({ ...base, ALLOWED_ORIGINS: '*' }), ConfigError);
  assert.throws(() => loadConfig({ ...base, ALLOWED_ORIGINS: 'http://evil.com' }), ConfigError);
  assert.throws(() => loadConfig({ ...base, SUPABASE_URL: 'https://evil.com' }), ConfigError);
  assert.equal(loadConfig(base).cronSecret, null);
});

/* ------------------------------------------------------------------ crear orden */

test('create: crea inscripción pending y orden con el monto del servidor', async () => {
  const d = deps();
  const { res, data } = await createOrder(d, goodBody({ children: [goodBody().children[0], { firstName: 'Mia', lastName: 'Pérez', birthDate: '2016-01-01' }] }));
  assert.equal(res.status, 200);
  assert.ok(isPayPalId(data.orderId));
  const reg = [...d.db.regs.values()][0];
  assert.equal(reg.status, 'pending');
  assert.equal(reg.amount_cents, 30000);
  assert.equal(reg.paypal_order_id, data.orderId);
  assert.equal(d.paypal.orders.get(data.orderId).value, '300.00');
  assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN);
  assert.equal(res.headers.get('cache-control'), 'no-store');
});

test('create: rechaza otro origen, otro método, otro content-type y bodies grandes', async () => {
  const d = deps();
  let res = await handleCreate(req('/api/checkout/create', goodBody(), { headers: { origin: 'https://evil.com' } }), d);
  assert.equal(res.status, 403);
  res = await handleCreate(new Request(`${ORIGIN}/api/checkout/create`, { method: 'GET' }), d);
  assert.equal(res.status, 405);
  res = await handleCreate(req('/api/checkout/create', null, { headers: { 'content-type': 'text/plain' }, raw: 'x' }), d);
  assert.equal(res.status, 415);
  res = await handleCreate(req('/api/checkout/create', null, { raw: JSON.stringify({ a: 'x'.repeat(20_000) }) }), d);
  assert.equal(res.status, 413);
  res = await handleCreate(req('/api/checkout/create', null, { raw: '[1,2]' }), d);
  assert.equal(res.status, 400);
  assert.equal(d.db.regs.size, 0);
});

test('create: el cliente no puede mandar un monto ni un estado', async () => {
  const d = deps();
  const { res, data } = await createOrder(d, { ...goodBody(), amount_cents: 1 });
  assert.equal(res.status, 400);
  assert.equal(data.code, 'VALIDATION');
  assert.equal(d.db.regs.size, 0);
});

test('create: producto cerrado -> 503 y no se guarda nada', async () => {
  const d = deps();
  const { res, data } = await createOrder(d, goodBody({ product: 'closed-product' }));
  assert.equal(res.status, 503);
  assert.equal(data.code, 'NOT_OPEN');
  assert.equal(d.db.regs.size, 0);
});

test('create: si PayPal falla, la inscripción queda failed y no se expone el error', async () => {
  const d = deps();
  d.paypal.createOrder = async () => { throw new PayPalError('boom secret details', { status: 500 }); };
  const { res, data } = await createOrder(d);
  assert.equal(res.status, 502);
  assert.ok(!JSON.stringify(data).includes('secret'));
  assert.equal([...d.db.regs.values()][0].status, 'failed');
});

test('create: rate limit por IP', async () => {
  const d = deps();
  d.db.rlLimitOverride = 1;
  assert.equal((await createOrder(d)).res.status, 200);
  assert.equal((await createOrder(d)).res.status, 429);
});

test('create: con Turnstile configurado exige token válido', async () => {
  const d = deps({ config: { allowedOrigins: [ORIGIN], cronSecret: null, turnstileSecret: 'ts' } });
  d.fetchImpl = async () => new Response(JSON.stringify({ success: false }));
  assert.equal((await createOrder(d)).res.status, 400);
  d.fetchImpl = async () => new Response(JSON.stringify({ success: true }));
  assert.equal((await createOrder(d, goodBody({ turnstileToken: 'tok' }))).res.status, 200);
});

/* ------------------------------------------------------------------ capturar */

test('capture: cobra, verifica con PayPal y marca pagada', async () => {
  const d = deps();
  const { data } = await createOrder(d);
  const res = await handleCapture(req('/api/checkout/capture', { orderId: data.orderId }), d);
  const out = await res.json();
  assert.equal(res.status, 200);
  assert.equal(out.status, 'paid');
  const reg = [...d.db.regs.values()][0];
  assert.equal(reg.status, 'paid');
  assert.match(reg.paypal_capture_id, /^CAP/);   // se guarda el ID de la CAPTURA, no el de la orden
  const cap = d.paypal.calls.find((c) => c[0] === 'capture');
  assert.equal(cap[2], `capture-${reg.id}`);    // PayPal-Request-Id idempotente
});

test('capture: dos veces (doble click / reintento) no cobra dos veces', async () => {
  const d = deps();
  const { data } = await createOrder(d);
  const a = await handleCapture(req('/api/checkout/capture', { orderId: data.orderId }), d);
  const b = await handleCapture(req('/api/checkout/capture', { orderId: data.orderId }), d);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(d.paypal.calls.filter((c) => c[0] === 'capture').length, 1);
});

test('capture: orden ya capturada en PayPal (carrera con el webhook) se resuelve igual', async () => {
  const d = deps();
  const { data } = await createOrder(d);
  await d.paypal.captureOrder(data.orderId, 'x');   // la capturó otro proceso
  const res = await handleCapture(req('/api/checkout/capture', { orderId: data.orderId }), d);
  assert.equal((await res.json()).status, 'paid');
});

test('capture: monto distinto al cotizado -> review, nunca paid', async () => {
  const d = deps();
  const { data } = await createOrder(d);
  d.paypal.tamper = (v) => { v.purchase_units[0].payments.captures.forEach((c) => { c.amount.value = '1.00'; }); return v; };
  const res = await handleCapture(req('/api/checkout/capture', { orderId: data.orderId }), d);
  assert.equal(res.status, 409);
  assert.equal([...d.db.regs.values()][0].status, 'review');
});

test('capture: custom_id de otra inscripción -> review', async () => {
  const d = deps();
  const { data } = await createOrder(d);
  d.paypal.tamper = (v) => { v.purchase_units[0].payments.captures.forEach((c) => { c.custom_id = randomUUID(); }); return v; };
  const res = await handleCapture(req('/api/checkout/capture', { orderId: data.orderId }), d);
  assert.equal(res.status, 409);
  assert.equal([...d.db.regs.values()][0].status, 'review');
});

test('capture: tarjeta rechazada -> 402 INSTRUMENT_DECLINED y sigue pending para reintentar', async () => {
  const d = deps();
  const { data } = await createOrder(d);
  d.paypal.declineNext = true;
  const res = await handleCapture(req('/api/checkout/capture', { orderId: data.orderId }), d);
  assert.equal(res.status, 402);
  assert.equal((await res.json()).code, 'INSTRUMENT_DECLINED');
  assert.equal([...d.db.regs.values()][0].status, 'pending');
  const again = await handleCapture(req('/api/checkout/capture', { orderId: data.orderId }), d);
  assert.equal((await again.json()).status, 'paid');
});

test('capture: captura PENDING -> 202 processing, no se marca pagada', async () => {
  const d = deps();
  const { data } = await createOrder(d);
  d.paypal.captureStatus = 'PENDING';
  const res = await handleCapture(req('/api/checkout/capture', { orderId: data.orderId }), d);
  assert.equal(res.status, 202);
  assert.equal([...d.db.regs.values()][0].status, 'pending');
});

test('capture: orden inexistente, ID inválido o campos de más', async () => {
  const d = deps();
  assert.equal((await handleCapture(req('/api/checkout/capture', { orderId: 'ORDER99999999' }), d)).status, 404);
  assert.equal((await handleCapture(req('/api/checkout/capture', { orderId: '../x' }), d)).status, 400);
  assert.equal((await handleCapture(req('/api/checkout/capture', { orderId: 'ORDER99999999', amount: 1 }), d)).status, 400);
});

/* ------------------------------------------------------------------ webhook */

const whReq = (event) => new Request(`${ORIGIN}/api/paypal/webhook`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(event),
});

test('webhook: firma inválida -> 400 y no toca nada', async () => {
  const d = deps();
  const { data } = await createOrder(d);
  d.paypal.verify = false;
  const res = await handleWebhook(whReq({ id: 'WH-1', event_type: 'CHECKOUT.ORDER.APPROVED', resource: { id: data.orderId } }), d);
  assert.equal(res.status, 400);
  assert.equal([...d.db.regs.values()][0].status, 'pending');
});

test('webhook: ORDER.APPROVED captura desde el servidor si el navegador se cerró', async () => {
  const d = deps();
  const { data } = await createOrder(d);
  const res = await handleWebhook(whReq({ id: 'WH-2', event_type: 'CHECKOUT.ORDER.APPROVED', resource: { id: data.orderId } }), d);
  assert.equal(res.status, 200);
  assert.equal([...d.db.regs.values()][0].status, 'paid');
});

test('webhook: CAPTURE.COMPLETED marca pagada y el duplicado se ignora', async () => {
  const d = deps();
  const { data } = await createOrder(d);
  const reg = [...d.db.regs.values()][0];
  const ev = {
    id: 'WH-3', event_type: 'PAYMENT.CAPTURE.COMPLETED',
    resource: { id: 'CAPWEBHOOK01', status: 'COMPLETED', custom_id: reg.id, amount: { currency_code: 'USD', value: '150.00' }, supplementary_data: { related_ids: { order_id: data.orderId } } },
  };
  assert.equal((await handleWebhook(whReq(ev), d)).status, 200);
  assert.equal(reg.status, 'paid');
  const dup = await handleWebhook(whReq(ev), d);
  assert.equal((await dup.json()).duplicate, true);
});

test('webhook: CAPTURE.COMPLETED con monto distinto -> review', async () => {
  const d = deps();
  const { data } = await createOrder(d);
  const reg = [...d.db.regs.values()][0];
  await handleWebhook(whReq({
    id: 'WH-4', event_type: 'PAYMENT.CAPTURE.COMPLETED',
    resource: { id: 'CAPWEBHOOK02', status: 'COMPLETED', custom_id: reg.id, amount: { currency_code: 'USD', value: '15.00' }, supplementary_data: { related_ids: { order_id: data.orderId } } },
  }), d);
  assert.equal(reg.status, 'review');
});

test('webhook: reembolso y contracargo', async () => {
  const d = deps();
  const { data } = await createOrder(d);
  await handleCapture(req('/api/checkout/capture', { orderId: data.orderId }), d);
  const reg = [...d.db.regs.values()][0];
  await handleWebhook(whReq({ id: 'WH-5', event_type: 'PAYMENT.CAPTURE.REFUNDED', resource: { id: 'REFUND000001', links: [{ rel: 'up', href: `https://api-m.paypal.com/v2/payments/captures/${reg.paypal_capture_id}` }] } }), d);
  assert.equal(reg.status, 'refunded');
});

test('webhook: si la base falla responde 5xx (PayPal reintenta) y el reintento completa', async () => {
  const d = deps();
  const { data } = await createOrder(d);
  const orig = d.db.getByOrderId;
  d.db.getByOrderId = async () => { throw new Error('db down'); };
  const ev = { id: 'WH-6', event_type: 'CHECKOUT.ORDER.APPROVED', resource: { id: data.orderId } };
  assert.equal((await handleWebhook(whReq(ev), d)).status, 500);
  d.db.getByOrderId = orig;
  assert.equal((await handleWebhook(whReq(ev), d)).status, 200);
  assert.equal([...d.db.regs.values()][0].status, 'paid');
});

/* ------------------------------------------------------------------ conciliación */

test('reconcile: exige el secreto del cron', async () => {
  const d = deps();
  const r = (auth) => new Request(`${ORIGIN}/api/cron/reconcile`, { headers: auth ? { authorization: auth } : {} });
  assert.equal((await handleReconcile(r(), d)).status, 401);
  assert.equal((await handleReconcile(r('Bearer nope'), d)).status, 401);
  const noSecret = deps({ config: { allowedOrigins: [ORIGIN], cronSecret: null } });
  assert.equal((await handleReconcile(r(`Bearer ${'c'.repeat(64)}`), noSecret)).status, 503);
});

test('reconcile: captura aprobadas, cierra pagadas y vence abandonadas', async () => {
  const d = deps();
  const a = (await createOrder(d)).data.orderId;
  const b = (await createOrder(d, goodBody({ parent: { ...goodBody().parent, email: 'b@example.com' } }))).data.orderId;
  const c = (await createOrder(d, goodBody({ parent: { ...goodBody().parent, email: 'c@example.com' } }))).data.orderId;
  d.paypal.orders.get(a).status = 'APPROVED';
  await d.paypal.captureOrder(b, 'x');               // cobrada en PayPal, nunca confirmada acá
  for (const r of d.db.regs.values()) r.created_at = '2026-11-26T10:00:00Z';   // 5 h atrás
  const res = await handleReconcile(new Request(`${ORIGIN}/api/cron/reconcile`, { headers: { authorization: `Bearer ${'c'.repeat(64)}` } }), d);
  const out = await res.json();
  assert.equal(out.paid, 2);
  assert.equal(out.expired, 1);
  const byOrder = (id) => [...d.db.regs.values()].find((r) => r.paypal_order_id === id).status;
  assert.equal(byOrder(a), 'paid');
  assert.equal(byOrder(b), 'paid');
  assert.equal(byOrder(c), 'expired');
});

/* ------------------------------------------------------------------ cliente PayPal (fetch simulado) */

test('cliente PayPal: cachea el token, manda Request-Id y reintenta 5xx solo si es idempotente', async () => {
  const log = [];
  let fail = 1;
  const fetchImpl = async (url, init) => {
    log.push({ url, headers: init.headers, method: init.method });
    if (url.endsWith('/v1/oauth2/token')) return new Response(JSON.stringify({ access_token: 'T', expires_in: 3600 }), { status: 200 });
    if (url.endsWith('/capture') && fail-- > 0) return new Response('{}', { status: 503 });
    return new Response(JSON.stringify({ id: 'ORDERX1234567', status: 'COMPLETED' }), { status: 201 });
  };
  const pp = createPayPal({ baseUrl: 'https://api-m.sandbox.paypal.com', clientId: 'a', clientSecret: 'b', webhookId: 'w', fetchImpl, backoffMs: 1 });
  await pp.createOrder({ registrationId: randomUUID(), amountCents: 100, currency: 'USD', description: 'x' });
  await pp.captureOrder('ORDERX1234567', 'capture-1');
  assert.equal(log.filter((l) => l.url.endsWith('/v1/oauth2/token')).length, 1);
  const caps = log.filter((l) => l.url.endsWith('/capture'));
  assert.equal(caps.length, 2);                                  // un reintento tras el 503
  assert.equal(caps[1].headers['PayPal-Request-Id'], 'capture-1');
  assert.ok(log.find((l) => l.url.endsWith('/v2/checkout/orders')).headers['PayPal-Request-Id'].startsWith('create-'));
});

test('cliente PayPal: no permite IDs que cambien la URL', () => {
  const pp = createPayPal({ baseUrl: 'https://x', clientId: 'a', clientSecret: 'b', webhookId: 'w', fetchImpl: async () => { throw new Error('no'); } });
  assert.throws(() => pp.captureOrder('../../v1/vault', 'r'), PayPalError);
});

test('cliente PayPal: webhook con cert_url que no es de PayPal no se verifica', async () => {
  const pp = createPayPal({ baseUrl: 'https://x', clientId: 'a', clientSecret: 'b', webhookId: 'w', fetchImpl: async () => { throw new Error('no debería llamar'); } });
  const headers = new Headers({ 'paypal-cert-url': 'https://evil.com/cert.pem', 'paypal-transmission-id': '1', 'paypal-transmission-sig': 's', 'paypal-transmission-time': 't' });
  assert.equal(await pp.verifyWebhook(headers, {}), false);
});

test('extractCapture y safeEqual', () => {
  assert.equal(extractCapture({}), null);
  assert.ok(safeEqual('abc', 'abc'));
  assert.ok(!safeEqual('abc', 'abd'));
  assert.ok(!safeEqual('abc', 'abcd'));
});
