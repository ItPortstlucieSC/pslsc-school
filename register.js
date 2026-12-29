/**
 * Inscripción (/register): 1) datos, con la firma del deslinde, 2) forma de pago, términos, autorización y PayPal.
 * Los precios salen de pricing.js y los vuelve a calcular el servidor.
 */
import { CONFIG } from './config.js';
import { initAnalytics, readUtms, track } from './analytics.js';
import { WAIVER_VERSION, RELATIONSHIPS, US_STATES } from './waiver.js';
import { TERMS_VERSION } from './terms.js';
import { PROGRAM, PLANS, MAX_MONTHS, quote, isOpen, money, longDate, authorizationText } from './pricing.js';
import { planCard } from './plans.js';
import { api, confirmPayment, mountPayPal } from './checkout.js';

const $ = (sel, root = document) => root.querySelector(sel);
const form = $('[data-step="details"]');
const payment = $('[data-step="payment"]');
const childrenBox = $('[data-children]');
const plansBox = $('[data-plans]');
const monthsBox = $('[data-months]');
const acceptTerms = $('[data-accept-terms]');
const accept = $('[data-accept]');

// Referencia del último pago empezado: si el padre cierra o recarga, se puede saber si quedó pago.
const REF_KEY = 'pslsc-school-ref';
const store = {
  get() { try { return localStorage.getItem(REF_KEY); } catch { return null; } },
  set(v) { try { localStorage.setItem(REF_KEY, v); } catch { /* modo privado */ } },
};
const confirmationUrl = (ref) => `/confirmation?ref=${encodeURIComponent(ref)}`;

let reference = null;

/* ---------- Chicos ---------- */

const childBlocks = () => [...childrenBox.querySelectorAll('[data-child]')];

function refreshChildren() {
  const blocks = childBlocks();
  blocks.forEach((block, i) => {
    $('[data-child-title]', block).textContent = blocks.length > 1 ? `Child ${i + 1}` : 'Child';
    $('[data-remove]', block).hidden = blocks.length === 1;
    block.querySelectorAll('[data-name]').forEach((input) => {
      input.id = `child-${i}-${input.dataset.name}`;
      input.previousElementSibling.htmlFor = input.id;
    });
    const dob = $('[data-dob]', block);
    dob.firstElementChild.id = `child-${i}-birthDate`;
    dob.previousElementSibling.htmlFor = dob.firstElementChild.id;
  });
  $('[data-add-child]').hidden = blocks.length >= PROGRAM.maxChildren;
}

const pad = (n) => String(n).padStart(2, '0');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Mes / día / año, siempre en el orden de EE. UU. (un input de fecha lo ordena según el idioma del navegador). */
function fillDob(dob) {
  const [month, day, year] = dob.children;
  const lastYear = new Date().getFullYear() - PROGRAM.minAge;
  month.append(...MONTHS.map((m, i) => new Option(m, pad(i + 1))));
  day.append(...Array.from({ length: 31 }, (_, i) => new Option(i + 1, pad(i + 1))));
  year.append(...Array.from({ length: PROGRAM.maxAge - PROGRAM.minAge + 2 }, (_, i) => new Option(lastYear - i, lastYear - i)));
}

/** 'YYYY-MM-DD', o vacío si falta elegir algo. */
function readDob(dob) {
  const [month, day, year] = [...dob.children].map((s) => s.value);
  return month && day && year ? `${year}-${month}-${day}` : '';
}

function addChild(focus = false) {
  const block = $('[data-child-template]').content.cloneNode(true);
  fillDob($('[data-dob]', block));
  $('[data-name="gender"]', block).append(...PROGRAM.genders.map((g) => new Option(g, g)));
  $('[data-name="size"]', block).append(...PROGRAM.sizes.map((s) => new Option(s, s)));
  childrenBox.append(block);
  refreshChildren();
  if (focus) $('[data-name="firstName"]', childBlocks().at(-1)).focus();
}

/* ---------- Paso 1 ---------- */

function readForm() {
  const v = (name) => form.elements[name].value.trim();
  return {
    parent: { firstName: v('firstName'), lastName: v('lastName'), relationship: v('relationship'), email: v('email'), phone: v('phone'), address: v('address'), city: v('city'), state: v('state') },
    zip: v('zip'),
    children: childBlocks().map((b) => Object.fromEntries([...b.querySelectorAll('[data-name], [data-dob]')]
      .map((el) => (el.dataset.name ? [el.dataset.name, el.value.trim()] : ['birthDate', readDob(el)])))),
    consent: { parentOrGuardian: form.elements.guardian.checked, waiver: form.elements.waiver.checked, waiverVersion: WAIVER_VERSION },
    utm: readUtms(window.location.search),
    company: form.elements.company.value,
  };
}

/** El input que corresponde a un campo del servidor ('parent.email', 'children[1].size', ...). */
function inputFor(field = '') {
  const child = /^children\[(\d+)\]\.(\w+)$/.exec(field);
  if (child) {
    const block = childBlocks()[Number(child[1])];
    if (child[2] !== 'birthDate') return $(`[data-name="${child[2]}"]`, block);
    const parts = [...$('[data-dob]', block).children];
    return parts.find((s) => !s.value) || parts[2];
  }
  if (field === 'consent.parentOrGuardian') return form.elements.guardian;
  if (field === 'consent.waiver') return form.elements.waiver;
  return form.elements[field.replace('parent.', '')] || null;
}

function showMessage(sel, text, state = '') {
  const el = $(sel);
  el.textContent = text || '';
  el.dataset.state = state;
}

function clearFieldError(input) {
  input.removeAttribute('aria-invalid');
  input.removeAttribute('aria-describedby');
  $('#field-error')?.remove();
}

/** Muestra el error al lado del campo y lo enfoca. Si no es de un campo, va arriba del botón. */
function showFieldError(field, message) {
  const input = inputFor(field);
  if (!(input instanceof Element)) { showMessage('[data-form-msg]', message, 'err'); return; }
  const error = Object.assign(document.createElement('p'), { id: 'field-error', className: 'msg', textContent: message });
  error.dataset.state = 'err';
  (input.type === 'checkbox' ? input.closest('label') : input.closest('[data-dob]') || input).after(error);
  input.setAttribute('aria-invalid', 'true');
  input.setAttribute('aria-describedby', 'field-error');
  input.focus();
}

/** Primer campo vacío en orden. El detalle (formatos, edades) lo valida el servidor. */
function firstEmpty(data) {
  const parent = Object.entries(data.parent).find(([, v]) => !v);
  if (parent) return `parent.${parent[0]}`;
  if (!data.zip) return 'zip';
  for (const [i, c] of data.children.entries()) {
    const empty = Object.entries(c).find(([k, v]) => !v && k !== 'medical');
    if (empty) return `children[${i}].${empty[0]}`;
  }
  const consent = Object.entries(data.consent).find(([, v]) => !v);
  return consent ? `consent.${consent[0]}` : null;
}

const REQUIRED = {
  'consent.parentOrGuardian': 'Please confirm you’re the parent or legal guardian.',
  'consent.waiver': 'Please read and sign the waiver to continue.',
};

async function submitDetails(event) {
  event.preventDefault();
  form.querySelectorAll('[aria-invalid]').forEach(clearFieldError);
  showMessage('[data-form-msg]', '');
  const data = readForm();
  const empty = firstEmpty(data);
  if (empty) {
    showFieldError(empty, REQUIRED[empty] || 'Please complete this field.');
    return;
  }
  const button = $('[data-continue]');
  button.disabled = true;
  button.textContent = 'Saving…';
  const out = await api('/api/registration', data);
  button.disabled = false;
  button.textContent = 'Continue to payment';
  if (!out.ok) {
    showFieldError(out.field, out.message || 'Something went wrong. Please try again.');
    return;
  }
  reference = out.reference;
  jerseysOwned = out.jerseysOwned;
  $('[data-summary]').textContent = `${data.children.map((c) => `${c.firstName} ${c.lastName}`).join(', ')} · ${data.parent.email}`;
  showPayment();
}

function showStep(step, title) {
  [form, payment].forEach((el) => { el.hidden = el !== step; });
  title.focus({ preventScroll: true });
  window.scrollTo({ top: 0 });
}

/* ---------- Paso 2: pago ---------- */

const selectedPlan = () => $('input:checked', plansBox)?.value;
const selectedMonths = () => Number($('input:checked', monthsBox)?.value) || 1;
let jerseysOwned = 0;   // chicos que ya tienen la camiseta de un mes anterior (lo dice el servidor)
const quoteFor = (plan, months = 1) => quote(plan, childBlocks().length, undefined, { months, jerseys: childBlocks().length - jerseysOwned });
const currentQuote = () => quoteFor(selectedPlan(), selectedMonths());

function fillMonths() {
  const wanted = selectedMonths();
  monthsBox.querySelectorAll('label').forEach((el) => el.remove());
  monthsBox.append(...Array.from({ length: MAX_MONTHS }, (_, i) => {
    const label = Object.assign(document.createElement('label'), { className: 'months__opt' });
    label.append(Object.assign(document.createElement('input'), { type: 'radio', name: 'months', value: i + 1, defaultChecked: i + 1 === wanted }),
      Object.assign(document.createElement('span'), { textContent: i ? `${i + 1} months` : '1 month' }));
    return label;
  }));
}

/** Lo que se cobra hoy y cada cobro automático, con su fecha. */
function fillSchedule(q) {
  const row = (label, cents) => {
    const div = document.createElement('div');
    div.append(Object.assign(document.createElement('dt'), { textContent: label }), Object.assign(document.createElement('dd'), { textContent: money(cents) }));
    return div;
  };
  $('[data-schedule]').replaceChildren(row('Today', q.dueTodayCents), ...q.installmentDates.map((d) => row(longDate(d), q.installmentCents)));
}

/** Si cambia lo que se paga, cambia la autorización: hay que volver a tildarla. */
function updateTerms() {
  accept.checked = false;
  const q = currentQuote();
  fillSchedule(q);
  $('[data-auth-title]').hidden = !q.installmentCount;
  $('[data-terms]').textContent = authorizationText(q);
  showMessage('[data-pay-msg]', '');
}

function getCheckout() {
  const q = currentQuote();
  if (!q || !acceptTerms.checked || !accept.checked) return null;
  return { reference, plan: q.plan, months: q.plan === 'month' ? q.months : undefined, termsAccepted: true, termsVersion: TERMS_VERSION, accepted: true, quoted: { dueTodayCents: q.dueTodayCents, totalCents: q.totalCents } };
}

function showPayment() {
  const wanted = selectedPlan() || new URLSearchParams(window.location.search).get('plan');
  const quotes = PLANS.map((p) => quoteFor(p)).filter(Boolean);
  const chosen = quotes.some((q) => q.plan === wanted) ? wanted : quotes[0]?.plan;
  plansBox.querySelectorAll('.plan').forEach((el) => el.remove());
  plansBox.append(...quotes.map((q) => planCard(q, { checked: q.plan === chosen })));
  fillMonths();
  showStep(payment, $('#pay-title'));
  selectPlan();
}

let mounting = 0;
let unmount = null;

async function selectPlan() {
  monthsBox.hidden = selectedPlan() !== 'month';
  updateTerms();
  const turn = mounting += 1;
  await unmount?.();
  unmount = null;
  const container = $('[data-paypal]');
  container.replaceChildren(Object.assign(document.createElement('p'), { className: 'paypal__loading', textContent: 'Loading PayPal…' }));
  const slot = document.createElement('div');
  try {
    const close = await mountPayPal({
      recurring: currentQuote().installmentCount > 0,
      container: slot,
      getCheckout,
      onStarted: (ref) => {
        reference = ref;
        store.set(ref);
        const q = currentQuote();
        track('InitiateCheckout', 'begin_checkout', { cents: q.totalCents, name: PROGRAM.label });
      },
      onApproved: (ref) => window.location.assign(confirmationUrl(ref)),
      onMessage: (text, state) => showMessage('[data-pay-msg]', text, state),
      beforeRender: () => { if (turn === mounting) container.replaceChildren(slot); },
    });
    if (turn !== mounting) close(); else unmount = close;
  } catch (err) {
    console.error('[school-register]', err);
    if (turn !== mounting) return;
    container.replaceChildren();
    showMessage('[data-pay-msg]', 'Payments are not available right now. Your details are saved. Please try again in a few minutes.', 'err');
  }
}

/* ---------- Arranque ---------- */

/** Si volvió después de pagar (cerró la pestaña, se cortó internet), lo lleva a su confirmación. */
async function recover() {
  const ref = store.get();
  if (!ref) return;
  const out = await confirmPayment(ref);
  if (!out.ok || !['enrolled', 'review'].includes(out.state)) return;
  const box = $('[data-recover]');
  const link = Object.assign(document.createElement('a'), { href: confirmationUrl(ref), textContent: 'See your confirmation' });
  box.replaceChildren('You already have a registration on this device. ', link, '. Use the form below only to add another child.');
  box.hidden = false;
}

$('[data-season]').textContent = `${PROGRAM.label} · ${PROGRAM.season}`;
form.elements.relationship.append(...RELATIONSHIPS.map((r) => new Option(r, r)));
form.elements.state.append(...US_STATES.map((s) => new Option(s, s, s === 'FL', s === 'FL')));
addChild();
if (!isOpen()) {
  form.replaceChildren(Object.assign(document.createElement('p'), { textContent: 'Registration for this period is closed.' }));
} else {
  form.addEventListener('submit', submitDetails);
  form.addEventListener('input', ({ target }) => {
    const invalid = target.closest('[data-dob]')?.querySelector('[aria-invalid]') || target;
    if (invalid.hasAttribute('aria-invalid')) clearFieldError(invalid);
  });
  $('[data-add-child]').addEventListener('click', () => addChild(true));
  childrenBox.addEventListener('click', (event) => {
    const remove = event.target.closest('[data-remove]');
    if (!remove) return;
    remove.closest('[data-child]').remove();
    refreshChildren();
    $('[data-add-child]').focus();
  });
  $('[data-edit]').addEventListener('click', () => showStep(form, form.elements.firstName));
  plansBox.addEventListener('change', selectPlan);
  monthsBox.addEventListener('change', selectPlan);
  for (const box of [acceptTerms, accept]) box.addEventListener('change', () => showMessage('[data-pay-msg]', ''));
  recover();
}
// Sin Google Tag Manager: quien lo administra puede sumar código, y en esta página hay datos de chicos y el pago.
initAnalytics({ ...CONFIG.analytics, gtmId: '' });
