/**
 * Validación estricta del alta (EXPRESS-INPUT-001): tipos, largos, formatos y lista blanca de claves. Lo que no está
 * en la lista se rechaza (evita que el cliente "cuele" campos como status o amount). Devuelve los valores normalizados.
 */

import { getProduct } from './catalog.js';

const TOP_KEYS = new Set(['product', 'parent', 'zip', 'children', 'consent', 'marketing', 'utm', 'company', 'turnstileToken']);
const PARENT_KEYS = new Set(['firstName', 'lastName', 'email', 'phone']);
const CHILD_KEYS = new Set(['firstName', 'lastName', 'birthDate']);
const CONSENT_KEYS = new Set(['parentOrGuardian', 'rulesAccepted']);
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
 * @param {{ catalog?: object, today?: string }} opts  today = 'YYYY-MM-DD' (inyectable en tests)
 */
export function validateRegistration(body, { catalog, today } = {}) {
  onlyKeys(body, TOP_KEYS, 'body');

  // Honeypot: un humano nunca lo completa. Se rechaza sin decir por qué.
  if (body.company !== undefined && body.company !== null && body.company !== '') fail('company', 'Invalid request.');

  const product = cleanString(body.product, 'product', { max: 60 });
  const p = getProduct(product, catalog);
  if (!p) fail('product', 'Unknown product.');

  const parentIn = body.parent;
  if (!parentIn || typeof parentIn !== 'object' || Array.isArray(parentIn)) fail('parent', 'Parent details are required.');
  onlyKeys(parentIn, PARENT_KEYS, 'parent');
  const email = cleanString(parentIn.email, 'parent.email', { max: 254 }).toLowerCase().replace(/\s/g, '');
  if (!EMAIL_RE.test(email)) fail('parent.email', 'Enter a valid email.');
  const phoneRaw = cleanString(parentIn.phone, 'parent.phone', { max: 25, optional: true });
  let phone = null;
  if (phoneRaw) {
    const digits = phoneRaw.replace(/[^\d+]/g, '');
    if (!/^\+?\d{10,15}$/.test(digits)) fail('parent.phone', 'Enter a valid phone number.');
    phone = digits;
  }
  const parent = {
    firstName: cleanName(parentIn.firstName, 'parent.firstName'),
    lastName: cleanName(parentIn.lastName, 'parent.lastName'),
    email,
    phone,
  };

  const zip = cleanString(body.zip, 'zip', { max: 10 });
  if (!ZIP_RE.test(zip)) fail('zip', 'Enter your 5-digit ZIP code.');

  if (!Array.isArray(body.children) || body.children.length < 1) fail('children', 'Add at least one child.');
  if (body.children.length > p.maxChildren) fail('children', `You can register up to ${p.maxChildren} children at once.`);
  const refDate = p.ageReferenceDate || today || new Date().toISOString().slice(0, 10);
  const children = body.children.map((c, i) => {
    const f = `children[${i}]`;
    if (!c || typeof c !== 'object' || Array.isArray(c)) fail(f, 'Invalid child.');
    onlyKeys(c, CHILD_KEYS, f);
    const birthDate = parseDate(c.birthDate, `${f}.birthDate`);
    const age = ageOn(birthDate, refDate);
    if (age < p.minAge || age > p.maxAge) fail(`${f}.birthDate`, `Children must be ${p.minAge}–${p.maxAge} years old.`);
    return { firstName: cleanName(c.firstName, `${f}.firstName`), lastName: cleanName(c.lastName, `${f}.lastName`), birthDate };
  });

  const consentIn = body.consent;
  if (!consentIn || typeof consentIn !== 'object' || Array.isArray(consentIn)) fail('consent', 'Consent is required.');
  onlyKeys(consentIn, CONSENT_KEYS, 'consent');
  if (consentIn.parentOrGuardian !== true) fail('consent.parentOrGuardian', 'Please confirm you’re the parent or guardian.');
  if (consentIn.rulesAccepted !== true) fail('consent.rulesAccepted', 'Please accept the terms to continue.');

  if (body.marketing !== undefined && typeof body.marketing !== 'boolean') fail('marketing', 'Invalid value.');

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
    product,
    parent,
    zip: zip.slice(0, 5),
    children,
    consent: { parentOrGuardian: true, rulesAccepted: true },
    marketing: body.marketing === true,
    utm,
    turnstileToken,
  };
}

/** Order ID de PayPal: alfanumérico en mayúsculas. Se valida antes de usarlo en URLs o filtros. */
export function isPayPalId(v) {
  return typeof v === 'string' && /^[A-Z0-9]{8,40}$/.test(v);
}
