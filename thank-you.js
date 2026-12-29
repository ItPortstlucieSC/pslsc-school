/**
 * Página de gracias (/thank-you). La puede abrir cualquiera. confirmation.js manda acá al padre cuando el pago está
 * confirmado, con ?ref=: solo en ese caso se muestra el detalle y se informa la compra (Purchase) a Meta y a Google Tag Manager.
 */
import { CONFIG } from './config.js';
import { initAnalytics, track } from './analytics.js';
import { PROGRAM, money, longDate } from './pricing.js';
import { confirmPayment } from './checkout.js';

const ref = new URLSearchParams(window.location.search).get('ref') || '';
if (ref) window.history.replaceState(null, '', window.location.pathname);   // el código de la compra no queda a la vista ni le llega a Meta
const fill = (sel, text) => document.querySelectorAll(sel).forEach((el) => { el.textContent = text; });

function showPurchase(out) {
  const remaining = out.totalCents - out.dueTodayCents;
  fill('[data-paid]', money(out.dueTodayCents));
  fill('[data-remaining]', money(remaining));
  document.querySelector('[data-remaining-row]').hidden = remaining === 0;
  fill('[data-children-count]', String(out.children));
  fill('[data-jerseys]', String(out.jerseys));
  document.querySelector('[data-jerseys-row]').hidden = !out.jerseys;
  fill('[data-reference]', out.reference);
  fill('[data-terms]', out.terms || '');
  fill('[data-start]', longDate(PROGRAM.termStarts[0]));
  if (out.whatsappUrl) {
    document.querySelector('[data-whatsapp]').href = out.whatsappUrl;
    document.querySelector('[data-whatsapp-row]').hidden = false;
  }
  document.querySelector('[data-purchase]').hidden = false;
}

/** La compra se informa a Meta y Google una sola vez, aunque se recargue la página. */
function trackOnce(out) {
  const key = `pslsc-school-tracked-${out.reference}`;
  try {
    if (localStorage.getItem(key)) return;
    localStorage.setItem(key, '1');
  } catch { /* modo privado: el eventID evita el duplicado en Meta */ }
  track('Purchase', 'purchase', { cents: out.totalCents, currency: out.currency, name: PROGRAM.label, id: out.reference });
}

async function loadPurchase(attempt = 1) {
  const out = await confirmPayment(ref);
  if (out.ok && out.state === 'enrolled') { showPurchase(out); trackOnce(out); return; }
  // Sin conexión o pago todavía en proceso: se reintenta un rato. La página de gracias queda igual.
  if (attempt < 5 && !['NOT_FOUND', 'VALIDATION'].includes(out.code)) setTimeout(loadPurchase, 3000, attempt + 1);
}

initAnalytics(CONFIG.analytics);
if (ref) loadPurchase();
