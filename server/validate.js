/**
 * Validación estricta del alta (EXPRESS-INPUT-001): tipos, largos, formatos y lista blanca de claves. Lo que no está
 * en la lista se rechaza (evita que el cliente "cuele" campos como status o amount). Devuelve los valores normalizados.
 */

import { PROGRAM, PLANS } from '../pricing.js';
import { WAIVER_VERSION, RELATIONSHIPS, US_STATES } from '../waiver.js';
import { TERMS_VERSION } from '../terms.js';

const TOP_KEYS = new Set(['parent', 'zip', 'children', 'consent', 'utm', 'company', 'turnstileToken']);
const PARENT_KEYS = new Set(['firstName', 'lastName', 'relationship', 'email', 'phone', 'address', 'city', 'state']);
const CHILD_KEYS = new Set(['firstName', 'lastName', 'birthDate', 'gender', 'size', 'medical']);
const CONSENT_KEYS = new Set(['parentOrGuardian', 'waiver', 'waiverVersion']);
const CHECKOUT_KEYS = new Set(['reference', 'plan', 'quoted', 'accepted', 'months', 'termsAccepted', 'termsVersion']);
const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'];

const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[a-z]{2,}$/i;
const ZIP_RE = /^\d{5}(-?\d{4})?$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
// Letras (cualquier idioma), espacios, apóstrofo, guion y punto. Sin < > ni caracteres de control.
const NAME_RE = /^[\p{L}\p{M}][\p{L}\p{M} .'’-]*$/u;

export class ValidationError extends Error {
  constructor(field, message) {
    super(message);
    this.field = field;
  }
}

function fail(field, message) { throw new ValidationError(field, message); }

function onlyKeys(obj, allowed, field) {
  for (const k of Object.keys(obj)) if (!allowed.has(k)) fail(field, 'Unexpected field.');
}

function cleanString(v, field, { max, min = 1, optional = false } = {}) {
  if (v === undefined || v === null || v === '') {
    if (optional) return null;
    fail(field, 'This field is required.');
  }
  if (typeof v !== 'string') fail(field, 'Invalid value.');
  // Normaliza espacios y saca caracteres de control.
  const s = v.normalize('NFC').replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
  if (s.length < min) { if (optional) return null; fail(field, 'This field is required.'); }
  if (s.length > max) fail(field, 'This value is too long.');
  return s;
}

function cleanName(v, field) {
  const s = cleanString(v, field, { max: 60 });
  if (!NAME_RE.test(s)) fail(field, 'Use letters only.');
  return s;
}

function parseDate(v, field) {
  const s = cleanString(v, field, { max: 10 });
  const m = DATE_RE.exec(s);
  if (!m) fail(field, 'Use the format YYYY-MM-DD.');
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (d.getUTCFullYear() !== +m[1] || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) fail(field, 'Invalid date.');
  return s;
}

/** Edad cumplida a la fecha de referencia (ambas 'YYYY-MM-DD'). */
export function ageOn(birthDate, refDate) {
  const [by, bm, bd] = birthDate.split('-').map(Number);
  const [ry, rm, rd] = refDate.split('-').map(Number);
  let age = ry - by;
  if (rm < bm || (rm === bm && rd < bd)) age -= 1;
  return age;
}

/**
 * @param {unknown} body  body ya parseado (objeto)
 * @param {{ program?: object, today?: string }} opts  today = 'YYYY-MM-DD' (inyectable en tests)
 */
export function validateRegistration(body, { program: p = PROGRAM, today } = {}) {
  onlyKeys(body, TOP_KEYS, 'body');

  // Honeypot: un humano nunca lo completa. Se rechaza sin decir por qué.
  if (body.company !== undefined && body.company !== null && body.company !== '') fail('company', 'Invalid request.');

  const parentIn = body.parent;
  if (!parentIn || typeof parentIn !== 'object' || Array.isArray(parentIn)) fail('parent', 'Parent details are required.');
  onlyKeys(parentIn, PARENT_KEYS, 'parent');
  const email = cleanString(parentIn.email, 'parent.email', { max: 254 }).toLowerCase().replace(/\s/g, '');
  if (!EMAIL_RE.test(email)) fail('parent.email', 'Enter a valid email.');
  const phoneRaw = cleanString(parentIn.phone, 'parent.phone', { max: 25 });
  const phone = phoneRaw.replace(/[^\d+]/g, '');
  if (!/^\+?\d{10,15}$/.test(phone)) fail('parent.phone', 'Enter a valid phone number.');
  const parent = {
    firstName: cleanName(parentIn.firstName, 'parent.firstName'),
    lastName: cleanName(parentIn.lastName, 'parent.lastName'),
    email,
    phone,
    // Los pide el deslinde
    relationship: parentIn.relationship,
    address: cleanString(parentIn.address, 'parent.address', { max: 120 }),
    city: cleanString(parentIn.city, 'parent.city', { max: 60 }),
    state: parentIn.state,
  };
  if (!RELATIONSHIPS.includes(parent.relationship)) fail('parent.relationship', 'Choose your relationship to the children.');
  if (!US_STATES.includes(parent.state)) fail('parent.state', 'Choose your state.');

  const zip = cleanString(body.zip, 'zip', { max: 10 });
  if (!ZIP_RE.test(zip)) fail('zip', 'Enter your 5-digit ZIP code.');

  if (!Array.isArray(body.children) || body.children.length < 1) fail('children', 'Add at least one child.');
  if (body.children.length > p.maxChildren) fail('children', `You can register up to ${p.maxChildren} children at once.`);
  const refDate = today || new Date().toISOString().slice(0, 10);
  const children = body.children.map((c, i) => {
    const f = `children[${i}]`;
    if (!c || typeof c !== 'object' || Array.isArray(c)) fail(f, 'Invalid child.');
    onlyKeys(c, CHILD_KEYS, f);
    const birthDate = parseDate(c.birthDate, `${f}.birthDate`);
    const age = ageOn(birthDate, refDate);
    if (age < p.minAge || age > p.maxAge) fail(`${f}.birthDate`, `Children must be ${p.minAge}–${p.maxAge} years old.`);
    if (!p.genders.includes(c.gender)) fail(`${f}.gender`, 'Choose a gender.');
    if (!p.sizes.includes(c.size)) fail(`${f}.size`, 'Choose a size.');
    return { firstName: cleanName(c.firstName, `${f}.firstName`), lastName: cleanName(c.lastName, `${f}.lastName`), birthDate, gender: c.gender, size: c.size,
      medical: cleanString(c.medical, `${f}.medical`, { max: 500, optional: true }) };
  });
  if (new Set(children.map(childKey)).size !== children.length) fail('children', 'The same child is listed twice.');

  const consentIn = body.consent;
  if (!consentIn || typeof consentIn !== 'object' || Array.isArray(consentIn)) fail('consent', 'Consent is required.');
  onlyKeys(consentIn, CONSENT_KEYS, 'consent');
  if (consentIn.parentOrGuardian !== true) fail('consent.parentOrGuardian', 'Please confirm you’re the parent or guardian.');
  if (consentIn.waiver !== true) fail('consent.waiver', 'Please sign the waiver to continue.');
  if (consentIn.waiverVersion !== WAIVER_VERSION) fail('consent.waiver', 'The waiver was updated. Please reload the page and sign it again.');

  let utm = {};
  if (body.utm !== undefined && body.utm !== null) {
    if (typeof body.utm !== 'object' || Array.isArray(body.utm)) fail('utm', 'Invalid value.');
    onlyKeys(body.utm, new Set(UTM_KEYS), 'utm');
    for (const k of UTM_KEYS) {
      const v = cleanString(body.utm[k], `utm.${k}`, { max: 200, optional: true });
      if (v) utm[k] = v;
    }
  }

  const turnstileToken = cleanString(body.turnstileToken, 'turnstileToken', { max: 2048, optional: true });

  return {
    parent,
    zip: zip.slice(0, 5),
    children,
    consent: { parentOrGuardian: true },
    utm,
    turnstileToken,
  };
}

/** Identifica a un chico (mismo nombre y fecha) para no inscribirlo ni cobrarlo dos veces. */
export function childKey(c) {
  return `${c.firstName} ${c.lastName}`.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase() + `|${c.birthDate}`;
}

/** Body de /api/checkout/create. `quoted` es lo que vio el padre: solo se compara, nunca se cobra. */
export function validateCheckout(body) {
  onlyKeys(body, CHECKOUT_KEYS, 'body');
  if (!isUuid(body.reference)) fail('reference', 'Please fill in the form again.');
  if (!PLANS.includes(body.plan)) fail('plan', 'Choose how you want to pay.');
  if (body.termsAccepted !== true) fail('termsAccepted', 'Please accept the Registration Terms and Refund Policy to continue.');
  if (body.termsVersion !== TERMS_VERSION) fail('termsAccepted', 'The registration terms were updated. Please reload the page and review them.');
  if (body.accepted !== true) fail('accepted', 'Please authorize the payment to continue.');
  const q = body.quoted;
  if (!q || !Number.isInteger(q.dueTodayCents) || !Number.isInteger(q.totalCents)) fail('quoted', 'Invalid value.');
  const months = body.months ?? 1;
  if (!Number.isInteger(months) || months < 1 || months > 12) fail('months', 'Choose how many months.');
  return { reference: body.reference, plan: body.plan, months, quoted: { dueTodayCents: q.dueTodayCents, totalCents: q.totalCents } };
}

export const isUuid = (v) => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);

/** ID de orden / pago de PayPal. Se valida antes de usarlo en URLs o filtros. */
export function isPayPalId(v) {
  return typeof v === 'string' && /^[A-Z0-9]{8,40}$/.test(v);
}

export function isSubscriptionId(v) {
  return typeof v === 'string' && /^I-[A-Z0-9]{8,30}$/.test(v);
}
