/**
 * Manda la inscripción a ActiveCampaign: un solo contacto por mail, con los datos del padre, los de TODOS sus chicos
 * inscriptos y el estado del pago.
 *
 * - Los campos se buscan por su "personalization tag" (AC_FIELDS). Si falta alguno en AC se saltea y se avisa en los
 *   logs: nada se pierde, porque además se deja una nota en el contacto con el detalle completo.
 * - Las etiquetas (TAGS) disparan las automatizaciones. Con PayPal sandbox van con "TEST - " adelante, así una prueba
 *   nunca dispara el mail real.
 * - Nunca frena un pago: si AC falla, la inscripción queda marcada sin sincronizar y el cron la reintenta.
 */
import { money, floridaDate } from '../pricing.js';

const TIMEOUT_MS = 6000;
const MAX_CHILD_FIELDS = 5;
/** Lista de los inscriptos. Sin estar suscripto a una lista, AC no le manda a nadie los mails de una automatización. */
export const AC_LIST = 'Soccer School 2027 - Enrolled';

export const AC_FIELDS = [
  ['SCHOOL_STATUS', 'Soccer School - Status', 'text'],
  ['SCHOOL_PLAN', 'Soccer School - Payment plan', 'text'],
  ['SCHOOL_PAID', 'Soccer School - Amount paid', 'text'],
  ['SCHOOL_BALANCE', 'Soccer School - Balance due', 'text'],
  ['SCHOOL_REFERENCE', 'Soccer School - Reference', 'text'],
  ['SCHOOL_ZIP', 'Soccer School - ZIP code', 'text'],
  ['SCHOOL_ADDRESS', 'Soccer School - Address', 'text'],
  ['SCHOOL_RELATIONSHIP', 'Soccer School - Relationship', 'text'],
  ['SCHOOL_WAIVER', 'Soccer School - Waiver signed', 'text'],
  ['SCHOOL_TERMS', 'Soccer School - Terms and payment accepted', 'text'],
  ...Array.from({ length: MAX_CHILD_FIELDS }, (_, i) => [
    [`SCHOOL_CHILD_${i + 1}_NAME`, `Soccer School - Child ${i + 1} name`, 'text'],
    [`SCHOOL_CHILD_${i + 1}_DOB`, `Soccer School - Child ${i + 1} date of birth`, 'date'],
    [`SCHOOL_CHILD_${i + 1}_GENDER`, `Soccer School - Child ${i + 1} gender`, 'text'],
    [`SCHOOL_CHILD_${i + 1}_SIZE`, `Soccer School - Child ${i + 1} size`, 'text'],
  ]).flat(),
];

const STATUS_LABEL = {
  pending: 'Form submitted, not paid',
  active: 'Enrolled, payments in progress',
  paid: 'Enrolled, paid in full',
  past_due: 'Enrolled, payment failed',
  cancelled: 'Payments cancelled',
  review: 'Payment under review',
  refunded: 'Refunded',
  reversed: 'Payment reversed',
};

/** 'Full season' | 'Monthly, 3 months' */
function planLabel(reg) {
  if (!reg.plan) return '';
  if (reg.plan === 'full') return 'Full season';
  return `Monthly, ${reg.installment_count ? `${reg.installment_count + 1} months` : '1 month'}`;
}

/** '2018-05-10' -> '05/10/2018' (mes/día/año). */
const usDate = (iso) => iso.replace(/^(\d+)-(\d+)-(\d+)$/, '$2/$3/$1');

/** Constancia de lo aceptado: fecha (de Florida) y versión del texto. */
const accepted = (at, version) => (at ? `${usDate(floridaDate(Date.parse(at)))}, version ${version}` : '');

function tagFor(status) {
  if (status === 'pending') return 'Soccer School 2027 - Form submitted';
  if (status === 'active' || status === 'paid') return 'Soccer School 2027 - Enrolled';
  return 'Soccer School 2027 - Payment issue';
}

/** Valores por personalization tag. `children` son todos los del mail, no solo los de esta inscripción. */
export function contactFields(reg, children) {
  const g = reg.consent?.waiver?.guardian;
  const out = {
    SCHOOL_STATUS: STATUS_LABEL[reg.status] || reg.status,
    SCHOOL_PLAN: planLabel(reg),
    SCHOOL_PAID: reg.total_cents ? money(reg.paid_cents) : '',
    SCHOOL_BALANCE: reg.total_cents ? money(reg.total_cents - reg.paid_cents) : '',
    SCHOOL_REFERENCE: reg.id,
    SCHOOL_ZIP: reg.zip,
    SCHOOL_ADDRESS: g ? `${g.address}, ${g.city}, ${g.state} ${g.zip}` : '',
    SCHOOL_RELATIONSHIP: g?.relationship || '',
    SCHOOL_WAIVER: accepted(reg.consent?.waiver?.signedAt, reg.consent?.waiver?.version),
    SCHOOL_TERMS: accepted(reg.consent?.terms?.acceptedAt, reg.consent?.terms?.version),
  };
  children.slice(0, MAX_CHILD_FIELDS).forEach((c, i) => {
    out[`SCHOOL_CHILD_${i + 1}_NAME`] = `${c.firstName} ${c.lastName}`;
    out[`SCHOOL_CHILD_${i + 1}_DOB`] = c.birthDate;
    out[`SCHOOL_CHILD_${i + 1}_GENDER`] = c.gender;
    out[`SCHOOL_CHILD_${i + 1}_SIZE`] = c.size;
  });
  return out;
}

function noteText(reg, test) {
  const { SCHOOL_ADDRESS: address, SCHOOL_WAIVER: waiver, SCHOOL_TERMS: terms } = contactFields(reg, []);
  return [
    `${test ? '[TEST] ' : ''}Soccer School: ${STATUS_LABEL[reg.status] || reg.status}`,
    `Reference: ${reg.id}`,
    reg.plan ? `Plan: ${planLabel(reg)}. Paid ${money(reg.paid_cents)} of ${money(reg.total_cents)}` : null,
    `Parent: ${reg.parent_first_name} ${reg.parent_last_name}, ${reg.parent_phone || 'no phone'}, ${address || `ZIP ${reg.zip}`}`,
    ...reg.children.map((c) => `Child: ${c.firstName} ${c.lastName}, born ${usDate(c.birthDate)}, ${c.gender}, size ${c.size}${c.jersey ? ', training jersey' : ''}`),
    waiver && `Waiver signed: ${waiver}`,
    terms && `Terms and payment authorization accepted: ${terms}`,
  ].filter(Boolean).join('\n');
}

export function createActiveCampaign({ url, apiKey, test, fetchImpl = fetch, onMissing = () => {} }) {
  let fieldIds = null;
  let listId = null;
  const tagIds = new Map();

  async function call(method, path, body) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    try {
      const res = await fetchImpl(`${url}/api/3/${path}`, {
        method, signal: ctl.signal,
        headers: { 'Api-Token': apiKey, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw Object.assign(new Error(`ActiveCampaign ${res.status} en ${path.split('?')[0]}`), { status: res.status });
      return data;
    } finally {
      clearTimeout(t);
    }
  }

  async function loadFields() {
    const ids = new Map();
    for (let offset = 0; ; offset += 100) {
      const { fields = [] } = await call('GET', `fields?limit=100&offset=${offset}`);
      fields.forEach((f) => ids.set(String(f.perstag).toUpperCase(), f.id));
      if (fields.length < 100) return ids;
    }
  }

  async function findList() {
    for (let offset = 0; ; offset += 100) {
      const { lists = [] } = await call('GET', `lists?limit=100&offset=${offset}`);
      const list = lists.find((l) => l.name.trim().toLowerCase() === AC_LIST.toLowerCase());
      if (list || lists.length < 100) return list ? list.id : null;
    }
  }

  /** Solo suscribe a quien nunca estuvo en la lista: al que se dio de baja no se lo vuelve a sumar. */
  async function subscribe(contactId) {
    listId ||= await findList();
    if (!listId) return onMissing([`lista "${AC_LIST}"`]);
    const { contactLists = [] } = await call('GET', `contacts/${contactId}/contactLists`);
    if (contactLists.some((l) => String(l.list) === String(listId))) return undefined;
    return call('POST', 'contactLists', { contactList: { list: listId, contact: contactId, status: 1 } });
  }

  async function tagId(name) {
    if (tagIds.has(name)) return tagIds.get(name);
    const { tags = [] } = await call('GET', `tags?limit=100&search=${encodeURIComponent(name)}`);
    let tag = tags.find((t) => t.tag.toLowerCase() === name.toLowerCase());
    if (!tag) ({ tag } = await call('POST', 'tags', { tag: { tag: name, tagType: 'contact', description: 'Soccer School registration' } }));
    tagIds.set(name, tag.id);
    return tag.id;
  }

  return {
    async sync(reg, children) {
      fieldIds ||= await loadFields();
      const values = contactFields(reg, children);
      const missing = Object.keys(values).filter((k) => !fieldIds.has(k));
      if (missing.length) onMissing(missing);
      const { contact } = await call('POST', 'contact/sync', {
        contact: {
          email: reg.parent_email, firstName: reg.parent_first_name, lastName: reg.parent_last_name, phone: reg.parent_phone || '',
          fieldValues: Object.entries(values).filter(([k]) => fieldIds.has(k)).map(([k, value]) => ({ field: fieldIds.get(k), value })),
        },
      });
      if (reg.status === 'active' || reg.status === 'paid') await subscribe(contact.id);
      // Primero los datos y la nota; la etiqueta al final, porque dispara el mail y ese mail usa los datos.
      await call('POST', 'notes', { note: { note: noteText(reg, test), relid: contact.id, reltype: 'Subscriber' } });
      await call('POST', 'contactTags', { contactTag: { contact: contact.id, tag: await tagId(`${test ? 'TEST - ' : ''}${tagFor(reg.status)}`) } });
      return missing;
    },

    /** Crea en AC los campos que falten (tools/ac-setup.mjs). */
    async ensureFields() {
      const have = await loadFields();
      const created = [];
      for (const [perstag, title, type] of AC_FIELDS) {
        if (have.has(perstag)) continue;
        const { field } = await call('POST', 'fields', { field: { type, title, perstag, visible: 1 } });
        await call('POST', 'fieldRels', { fieldRel: { field: field.id, relid: 0 } });   // visible en todas las listas
        created.push(perstag);
      }
      return created;
    },
  };
}
