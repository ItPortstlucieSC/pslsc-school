/**
 * Acceso a Supabase por PostgREST con la clave service_role (solo servidor; nunca llega al navegador).
 * Las operaciones que cambian el estado de un pago son funciones SQL atómicas (school_mark_paid, school_set_status):
 * la lógica de "no cobrar dos veces / no pisar un estado final" vive en la base, con el registro bloqueado.
 * Los filtros se arman con valores ya validados (UUID / ID de PayPal) y encodeURIComponent (EXPRESS-INJECT-001).
 */

const TIMEOUT_MS = 8000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class DbError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'DbError';
    this.status = status;
  }
}

export const isUuid = (v) => typeof v === 'string' && UUID_RE.test(v);

const REG_FIELDS = 'id,status,product,amount_cents,currency,paypal_order_id,paypal_capture_id,created_at';

export function createDb({ url, serviceKey, fetchImpl = fetch }) {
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
    if (!res.ok) throw new DbError(`Supabase ${res.status}: ${text.slice(0, 200)}`, res.status);
    return text ? JSON.parse(text) : null;
  }

  const rpc = (name, args) => rest('POST', `rpc/${name}`, { body: args });

  return {
    async insertRegistration(row) {
      const out = await rest('POST', `school_registrations?select=${REG_FIELDS}`, { body: row, prefer: 'return=representation' });
      return out[0];
    },

    /** Guarda el order ID solo si la inscripción sigue pendiente y todavía no tiene uno. */
    async attachOrder(registrationId, orderId) {
      if (!isUuid(registrationId)) throw new DbError('ID inválido', 400);
      const out = await rest(
        'PATCH',
        `school_registrations?id=eq.${registrationId}&status=eq.pending&paypal_order_id=is.null&select=${REG_FIELDS}`,
        { body: { paypal_order_id: orderId }, prefer: 'return=representation' },
      );
      return out[0] || null;
    },

    async getByOrderId(orderId) {
      const out = await rest('GET', `school_registrations?paypal_order_id=eq.${encodeURIComponent(orderId)}&select=${REG_FIELDS}&limit=1`);
      return out[0] || null;
    },

    async getByCaptureId(captureId) {
      const out = await rest('GET', `school_registrations?paypal_capture_id=eq.${encodeURIComponent(captureId)}&select=${REG_FIELDS}&limit=1`);
      return out[0] || null;
    },

    /** Pendientes con orden creada hace más de `olderThan` (ISO). Para la conciliación. */
    async listStalePending(olderThanIso, limit = 50) {
      return rest('GET', `school_registrations?status=eq.pending&paypal_order_id=not.is.null&created_at=lt.${encodeURIComponent(olderThanIso)}&order=created_at.asc&limit=${limit}&select=${REG_FIELDS}`);
    },

    /** Pendientes sin orden (PayPal falló al crearla) más viejas que `olderThan`. */
    async listOrphans(olderThanIso, limit = 50) {
      return rest('GET', `school_registrations?status=eq.pending&paypal_order_id=is.null&created_at=lt.${encodeURIComponent(olderThanIso)}&order=created_at.asc&limit=${limit}&select=${REG_FIELDS}`);
    },

    /** Marca pagada de forma atómica. Devuelve { result: 'paid' | 'already_paid' | 'amount_mismatch' | 'conflict' | 'not_found' }. */
    markPaid({ registrationId, orderId, captureId, amountCents, currency, source, payload }) {
      return rpc('school_mark_paid', {
        p_registration_id: registrationId, p_order_id: orderId, p_capture_id: captureId,
        p_amount_cents: amountCents, p_currency: currency, p_source: source, p_payload: payload ?? null,
      });
    },

    /** Cambia el estado solo si el actual está en `from`. Devuelve { result: 'updated' | 'unchanged' | 'not_found' }. */
    setStatus({ registrationId, from, to, source, payload }) {
      return rpc('school_set_status', {
        p_registration_id: registrationId, p_from: from, p_to: to, p_source: source, p_payload: payload ?? null,
      });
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
