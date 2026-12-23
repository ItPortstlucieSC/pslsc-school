/**
 * Pago con PayPal en el navegador (pago único o matrícula + cuotas).
 *
 * El padre nunca sale de la página: PayPal abre su ventana encima. Que esa ventana se cierre "bien" NO alcanza para dar
 * el pago por hecho: siempre se le pregunta al servidor (/api/checkout/confirm), y él a PayPal. El navegador tampoco
 * manda montos para cobrar, solo lo que estaba mostrando, para frenar si cambió el precio.
 */

const FAILED = 'Something went wrong with PayPal. Please try again.';

export async function api(path, body) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 30_000);
  try {
    const res = await fetch(path, {
      method: body ? 'POST' : 'GET',
      headers: body ? { 'Content-Type': 'application/json', Accept: 'application/json' } : { Accept: 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store', signal: ctl.signal,
    });
    return (await res.json().catch(() => null)) || { ok: false };
  } catch {
    return { ok: false, code: 'NETWORK', message: 'We could not connect. Check your internet connection and try again.' };
  } finally {
    clearTimeout(t);
  }
}

/** Estado real de una inscripción según PayPal: enrolled | processing | review | not_paid (o un error). */
export const confirmPayment = (reference) => api('/api/checkout/confirm', { reference });

let config = null;
const sdks = {};

// Cobro único y suscripción necesitan parámetros distintos del SDK: se carga uno por plan, con su propio nombre.
function loadSdk(plan) {
  sdks[plan] ||= (async () => {
    config ||= await api('/api/checkout/config');
    if (!config.ok) { config = null; throw new Error('config'); }
    const ns = `paypal_${plan}`;
    const params = new URLSearchParams({
      'client-id': config.clientId, currency: 'USD', locale: 'en_US', components: 'buttons', 'disable-funding': 'paylater,credit',
      ...(plan === 'full' ? { intent: 'capture' } : { intent: 'subscription', vault: 'true' }),
    });
    await new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = `https://www.paypal.com/sdk/js?${params}`;
      s.dataset.namespace = ns;
      s.onload = resolve;
      s.onerror = () => reject(new Error('sdk'));
      document.head.append(s);
    });
    return window[ns];
  })().catch((err) => { delete sdks[plan]; throw err; });
  return sdks[plan];
}

/**
 * Dibuja los botones. getCheckout() devuelve { reference, plan, quoted, accepted } o null si falta aceptar los términos.
 *   onStarted(reference)  se creó el pago: guardar la referencia para poder recuperarlo
 *   onApproved(reference) el padre aprobó: mostrar la página de confirmación, que verifica con el servidor
 */
export async function mountPayPal({ plan, container, getCheckout, onStarted, onApproved, onMessage, beforeRender = () => {} }) {
  const paypal = await loadSdk(plan);
  let reference = null;
  const create = async () => {
    const out = await api('/api/checkout/create', getCheckout());
    if (!out.ok) {
      onMessage(out.message || FAILED, 'err');
      throw new Error(out.code || 'create');
    }
    reference = out.reference;
    onStarted(reference);
    return out.paypalId;
  };
  const buttons = paypal.Buttons({
    style: { layout: 'vertical', shape: 'pill', color: 'black', label: plan === 'full' ? 'pay' : 'subscribe', height: 50 },
    onClick: (_data, actions) => {
      if (!getCheckout()) { onMessage('Please accept the payment terms above to continue.', 'err'); return actions.reject(); }
      onMessage('');
      return actions.resolve();
    },
    ...(plan === 'full' ? { createOrder: create } : { createSubscription: create }),
    onApprove: async (_data, actions) => {
      onMessage('Confirming your payment. Please don’t close this page.');
      const out = await confirmPayment(reference);
      if (out.code === 'INSTRUMENT_DECLINED' && actions.restart) {
        onMessage(out.message, 'err');
        return actions.restart();
      }
      return onApproved(reference);
    },
    onCancel: () => onMessage('You closed PayPal before paying. You have not been charged.'),
    onError: (err) => {
      console.error('[school-checkout]', err);
      const box = document.querySelector('[data-pay-msg]');
      if (box?.dataset.state !== 'err') onMessage(FAILED, 'err');   // no tapa un mensaje más preciso
    },
  });
  beforeRender();   // PayPal necesita que el contenedor ya esté en la página
  await buttons.render(container);
  return () => buttons.close();
}
