/**
 * Botones de PayPal para la inscripción de la Soccer School (lado navegador).
 *
 * Seguridad:
 * - El navegador NUNCA manda un monto: manda el alta y el servidor calcula cuánto se cobra (/api/checkout/create).
 * - La inscripción se da por pagada solo con la respuesta del servidor (/api/checkout/capture), que verifica con PayPal.
 * - Los mensajes se muestran con textContent (sin innerHTML).
 * - El SDK se carga desde www.paypal.com (único script de terceros de este flujo); el client-id es público.
 *
 * Uso:
 *   import { mountPayPalCheckout } from '/checkout.js';
 *   mountPayPalCheckout({
 *     container: document.querySelector('#paypal-buttons'),
 *     clientId: CONFIG.paypal.clientId,
 *     getRegistration: () => ({ product, parent, zip, children, consent, marketing, utm }),  // o null si el form no es válido
 *     onStatus: (msg, kind) => { ... },          // 'info' | 'error' | 'success'
 *     onPaid: ({ reference }) => { ... },
 *   });
 */

const SDK_ORIGIN = 'https://www.paypal.com';

function loadSdk(clientId) {
  if (window.paypal?.Buttons) return Promise.resolve(window.paypal);
  if (!/^[A-Za-z0-9_-]{20,128}$/.test(clientId || '')) return Promise.reject(new Error('PayPal client-id inválido'));
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    const params = new URLSearchParams({ 'client-id': clientId, currency: 'USD', intent: 'capture', components: 'buttons' });
    s.src = `${SDK_ORIGIN}/sdk/js?${params}`;
    s.async = true;
    s.onload = () => (window.paypal?.Buttons ? resolve(window.paypal) : reject(new Error('PayPal SDK sin Buttons')));
    s.onerror = () => reject(new Error('No cargó el SDK de PayPal'));
    document.head.appendChild(s);
  });
}

async function post(path, body) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 25_000);
  try {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      credentials: 'same-origin',
      cache: 'no-store',
      signal: ctl.signal,
    });
    const data = await res.json().catch(() => null);
    return { status: res.status, data: data || {} };
  } finally {
    clearTimeout(t);
  }
}

export async function mountPayPalCheckout({ container, clientId, getRegistration, onStatus = () => {}, onPaid = () => {} }) {
  let paypal;
  try {
    paypal = await loadSdk(clientId);
  } catch (err) {
    console.error('[school-checkout]', err);
    onStatus('Payments are not available right now. Please try again later.', 'error');
    return null;
  }

  const buttons = paypal.Buttons({
    style: { layout: 'vertical', shape: 'rect', label: 'pay' },

    // Se valida el form antes de abrir PayPal.
    onClick: (_data, actions) => {
      const reg = getRegistration();
      if (!reg) { onStatus('Please complete the form before paying.', 'error'); return actions.reject(); }
      onStatus('', 'info');
      return actions.resolve();
    },

    createOrder: async () => {
      const reg = getRegistration();
      if (!reg) throw new Error('form');
      const { data } = await post('/api/checkout/create', reg);
      if (!data.ok || !data.orderId) {
        onStatus(data.message || 'We could not start the payment. Please try again.', 'error');
        throw new Error(data.code || 'create_failed');
      }
      return data.orderId;
    },

    onApprove: async (data, actions) => {
      onStatus('Confirming your payment…', 'info');
      const { status, data: out } = await post('/api/checkout/capture', { orderId: data.orderID });
      if (out.code === 'INSTRUMENT_DECLINED') {
        onStatus(out.message, 'error');
        return actions.restart();   // PayPal vuelve a abrir el checkout para elegir otro medio
      }
      if (out.ok && out.status === 'paid') { onStatus('Payment received. You’re registered!', 'success'); onPaid({ reference: out.reference }); return undefined; }
      if (out.ok && out.status === 'processing') { onStatus('Your payment is being processed. We’ll email you as soon as it’s confirmed.', 'info'); return undefined; }
      onStatus(out.message || `We could not confirm the payment (${status}). If you were charged, we’ll email you.`, 'error');
      return undefined;
    },

    onCancel: () => onStatus('Payment cancelled. You have not been charged.', 'info'),
    onError: (err) => {
      console.error('[school-checkout]', err);
      onStatus('Something went wrong with PayPal. You have not been charged. Please try again.', 'error');
    },
  });

  if (!buttons.isEligible()) { onStatus('PayPal is not available in this browser.', 'error'); return null; }
  await buttons.render(container);
  return buttons;
}
