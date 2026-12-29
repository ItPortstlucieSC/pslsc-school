/**
 * Acceso a Supabase por PostgREST con la clave service_role (solo servidor; nunca llega al navegador).
 * Las operaciones que cambian el estado de un pago son funciones SQL atómicas (school_record_payment, school_set_status):
 * la lógica de "no cobrar dos veces / no pisar un estado final" vive en la base, con el registro bloqueado.
 * Los filtros se arman con valores ya validados (UUID / ID de PayPal) y encodeURIComponent (EXPRESS-INJECT-001).
 */

import { isUuid } from './validate.js';

const TIMEOUT_MS = 8000;

class DbError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'DbError';
    this.status = status;
  }
}

/** Motivo del error para los logs. Sin `details`: Postgres pone ahí la fila entera, con los datos de la familia. */
function reason(text) {
  try { const { code, message } = JSON.parse(text); return `${code} ${message}`.slice(0, 200); } catch { return 'sin detalle'; }
}

const enc = encodeURIComponent;
const TABLE = 'school_registrations';
const HAS_SPOT = 'status=in.(active,paid,past_due)';

/** Lo que ActiveCampaign tiene que mostrar: cambia con el estado y con cada cobro. */
export const syncKey = (reg) => (reg.paid_cents ? `${reg.status}_${reg.paid_cents}` : reg.status);

export function createDb({ url, serviceKey, program, fetchImpl = fetch }) {
  async function rest(method, path, { body, prefer } = {}) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    let res;
    try {
      res = await fetchImpl(`${url}/rest/v1/${path}`, {
        method,
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...(prefer ? { Prefer: prefer } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ctl.signal,
      });
    } catch {
      throw new DbError('La base no respondió', 0);
    } finally {
      clearTimeout(t);
    }
    const text = await res.text();
    if (!res.ok) throw new DbError(`Supabase ${res.status}: ${reason(text)}`, res.status);
    return text ? JSON.parse(text) : null;
  }

  const rpc = (name, args) => rest('POST', `rpc/${name}`, { body: args });

  /** Listados: solo las inscripciones de este programa (reales o de prueba, ver config.js). */
  const list = (filter) => rest('GET', `${TABLE}?program=eq.${enc(program)}&${filter}`);
  const one = async (filter) => (await rest('GET', `${TABLE}?${filter}&select=*&limit=1`))[0] || null;

  return {
    async insertRegistration(row) {
      return (await rest('POST', `${TABLE}?select=*`, { body: { ...row, program }, prefer: 'return=representation' }))[0];
    },

    /** Fija el plan y los montos cotizados. Solo si sigue pendiente y todavía no tiene un pago de PayPal asociado. */
    async setPlan(id, fields) {
      if (!isUuid(id)) throw new DbError('ID inválido', 400);
      const out = await rest('PATCH', `${TABLE}?id=eq.${id}&status=eq.pending&paypal_order_id=is.null&paypal_subscription_id=is.null&select=*`,
        { body: fields, prefer: 'return=representation' });
      return out[0] || null;
    },

    /** Asocia la orden o la suscripción de PayPal. column: 'paypal_order_id' | 'paypal_subscription_id'. */
    async attachPayPal(id, column, paypalId) {
      if (!isUuid(id) || !['paypal_order_id', 'paypal_subscription_id'].includes(column)) throw new DbError('ID inválido', 400);
      const out = await rest('PATCH', `${TABLE}?id=eq.${id}&status=eq.pending&${column}=is.null&select=*`,
        { body: { [column]: paypalId }, prefer: 'return=representation' });
      return out[0] || null;
    },

    async getById(id) {
      if (!isUuid(id)) throw new DbError('ID inválido', 400);
      return one(`id=eq.${id}`);
    },
    getByOrderId(id) { return one(`paypal_order_id=eq.${enc(id)}`); },
    getBySubscriptionId(id) { return one(`paypal_subscription_id=eq.${enc(id)}`); },

    /** Inscripciones con lugar tomado de un mail (para no inscribir dos veces y para mandar todos los chicos a AC). */
    listEnrolled(email) {
      return list(`parent_email=eq.${enc(email)}&${HAS_SPOT}&select=*&order=created_at.asc&limit=20`);
    },

    /** Inscripciones con lugar, para mandar los correos que falten. */
    listPaid() {
      return list(`${HAS_SPOT}&order=created_at.asc&limit=1000&select=*`);
    },
    /** Inscripciones creadas desde esa fecha que no se pagaron, de la más nueva a la más vieja. */
    listUnpaid(sinceIso) {
      return list(`status=in.(pending,expired,failed)&created_at=gte.${enc(sinceIso)}&order=created_at.desc&limit=1000&select=*`);
    },
    /** Mails con alguna inscripción que se pagó, se devolvió o hay que mirar a mano. */
    async listPaidEmails() {
      const rows = await list('status=not.in.(pending,expired,failed)&order=created_at.asc&limit=1000&select=parent_email');
      return new Set(rows.map((r) => r.parent_email));
    },
    /** De estas claves de correo, las que ya salieron. */
    async sentEmails(keys) {
      const sent = new Set();
      for (let i = 0; i < keys.length; i += 50) {
        const rows = await rest('GET', `school_settings?key=in.(${keys.slice(i, i + 50).map((k) => enc(`"${k}"`)).join(',')})&select=key`);
        rows.forEach((r) => sent.add(r.key));
      }
      return sent;
    },

    /** Chicos de un mail que ya recibieron la camiseta, aunque después hayan cancelado. */
    async listJerseyOwners(email) {
      const rows = await list(`parent_email=eq.${enc(email)}&status=in.(active,paid,past_due,cancelled)&select=children&limit=50`);
      return rows.flatMap((r) => r.children.filter((c) => c.jersey));
    },

    /** Chicos que ya tienen lugar con el programa de 4 meses (para el cupo). */
    async countProgramChildren() {
      const rows = await list(`plan=eq.full&${HAS_SPOT}&select=children`);
      return rows.reduce((n, r) => n + r.children.length, 0);
    },

    /** Para la conciliación: con pago de PayPal iniciado y sin terminar. */
    listUnsettled(olderThanIso, limit = 50) {
      return list(`status=in.(pending,active,past_due)&or=(paypal_order_id.not.is.null,paypal_subscription_id.not.is.null)&updated_at=lt.${enc(olderThanIso)}&order=updated_at.asc&limit=${limit}&select=*`);
    },
    /** Formularios que nunca llegaron a PayPal. */
    listAbandoned(olderThanIso, limit = 50) {
      return list(`status=eq.pending&paypal_order_id=is.null&paypal_subscription_id=is.null&created_at=lt.${enc(olderThanIso)}&limit=${limit}&select=*`);
    },
    /** Estados que no llegaron a ActiveCampaign (se cayó o tardó). */
    async listUnsynced(limit = 200) {
      const rows = await list(`status=not.in.(expired,failed)&order=updated_at.desc&limit=${limit}&select=*`);
      return rows.filter((r) => r.ac_synced_status !== syncKey(r));
    },
    /** Reserva el aviso a ActiveCampaign: si la página y el webhook llegan juntos, lo manda uno solo. true = le toca a este. */
    async claimSync(id, key) {
      if (!isUuid(id)) throw new DbError('ID inválido', 400);
      const out = await rest('PATCH', `${TABLE}?id=eq.${id}&or=(ac_synced_status.is.null,and(ac_synced_status.neq.${key},ac_synced_status.neq.sending_${key}))&select=id`,
        { body: { ac_synced_status: `sending_${key}` }, prefer: 'return=representation' });
      return out.length > 0;
    },
    async setSynced(id, key) {
      if (!isUuid(id)) throw new DbError('ID inválido', 400);
      await rest('PATCH', `${TABLE}?id=eq.${id}`, { body: { ac_synced_status: key } });
    },

    async touch(id) {
      if (!isUuid(id)) throw new DbError('ID inválido', 400);
      await rest('PATCH', `${TABLE}?id=eq.${id}`, { body: { updated_at: new Date().toISOString() } });
    },

    /** Registra un cobro confirmado. { result: 'recorded'|'duplicate'|'mismatch'|'conflict'|'not_found', status } */
    recordPayment({ registrationId, paypalId, amountCents, currency, source }) {
      return rpc('school_record_payment', {
        p_registration_id: registrationId, p_paypal_id: paypalId, p_amount_cents: amountCents, p_currency: currency, p_source: source,
      });
    },
    reversePayment({ paypalId, to, amountCents, source }) {
      return rpc('school_reverse_payment', { p_paypal_id: paypalId, p_to: to, p_amount_cents: amountCents ?? null, p_source: source });
    },

    /** Cambia el estado solo si el actual está en `from`. Devuelve { result: 'updated' | 'unchanged' | 'not_found' }. */
    setStatus({ registrationId, from, to, source, payload }) {
      return rpc('school_set_status', {
        p_registration_id: registrationId, p_from: from, p_to: to, p_source: source, p_payload: payload ?? null,
      });
    },

    async getSetting(key) {
      return (await rest('GET', `school_settings?key=eq.${enc(key)}&select=value&limit=1`))[0]?.value || null;
    },
    /** Guarda si no existía y devuelve el valor que quedó (si dos funciones corren a la vez, gana la primera). */
    async initSetting(key, value) {
      await rest('POST', 'school_settings', { body: { key, value }, prefer: 'resolution=ignore-duplicates' });
      return this.getSetting(key);
    },

    async removeSetting(key) {
      await rest('DELETE', `school_settings?key=eq.${enc(key)}`);
    },

    /** Webhooks: 'new' (procesar), 'retry' (llegó antes pero no terminó), 'done' (ya procesado: ignorar). */
    webhookBegin(eventId, eventType) {
      return rpc('school_webhook_begin', { p_event_id: eventId, p_event_type: eventType });
    },
    webhookDone(eventId) {
      return rpc('school_webhook_done', { p_event_id: eventId });
    },

    /** Rate limit por clave y ventana fija. true = permitido. */
    rateLimit(key, limit, windowSeconds) {
      return rpc('school_rate_limit', { p_key: key, p_limit: limit, p_window_seconds: windowSeconds });
    },
  };
}
