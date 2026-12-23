/**
 * Confirmación (/confirmation?ref=...). Muestra "You're in!" solo si el servidor dice que PayPal cobró.
 * Se puede recargar, abrir en otro momento o llegar desde una redirección de PayPal: siempre vuelve a preguntar.
 */
import { CONFIG } from './config.js';
import { initAnalytics, track } from './analytics.js';
import { PROGRAM, money, longDate } from './pricing.js';
import { confirmPayment } from './checkout.js';

const ref = new URLSearchParams(window.location.search).get('ref') || '';
const FAST_MS = 3000;
const SLOW_MS = 15_000;
const SLOW_AFTER = 15;      // consultas rápidas (unos 45 s) antes de mostrar "Still processing"
const STOP_AFTER = 60;      // unos 12 minutos: después lo cierran el webhook o el cron

function show(state) {
  document.querySelectorAll('[data-state]').forEach((el) => { el.hidden = el.dataset.state !== state; });
}
const fill = (sel, text) => document.querySelectorAll(sel).forEach((el) => { el.textContent = text; });

function showEnrolled(out) {
  const remaining = out.totalCents - out.dueTodayCents;
  fill('[data-paid]', money(out.dueTodayCents));
  fill('[data-remaining]', money(remaining));
  document.querySelector('[data-remaining-row]').hidden = remaining === 0;
  fill('[data-children-count]', String(out.children));
  fill('[data-terms]', remaining ? out.terms || '' : '');
  fill('[data-start]', longDate(PROGRAM.startsOn));
  show('enrolled');
  document.querySelector('[data-state="enrolled"] h1').focus();
  trackOnce(out);
}

/** La compra se informa a Meta/GA una sola vez, aunque se recargue la página. */
function trackOnce(out) {
  const key = `pslsc-school-tracked-${out.reference}`;
  try {
    if (localStorage.getItem(key)) return;
    localStorage.setItem(key, '1');
  } catch { /* modo privado: el eventID evita el duplicado en Meta */ }
  track('Purchase', 'purchase', { cents: out.totalCents, currency: out.currency, name: PROGRAM.label, id: out.reference });
}

async function check(attempt = 1) {
  const out = await confirmPayment(ref);
  if (out.ok && out.state === 'enrolled') return showEnrolled(out);
  if (out.ok && out.state !== 'processing') return show(out.state);
  if (['NOT_FOUND', 'VALIDATION'].includes(out.code)) return show('unknown');
  // Sin respuesta definitiva (o sin conexión): se sigue preguntando, nunca se afirma que falló.
  if (attempt >= SLOW_AFTER) show('processing');
  if (attempt < STOP_AFTER) setTimeout(check, attempt < SLOW_AFTER ? FAST_MS : SLOW_MS, attempt + 1);
  return undefined;
}

fill('[data-reference]', ref);
initAnalytics(CONFIG.analytics);
if (ref) check(); else show('unknown');
