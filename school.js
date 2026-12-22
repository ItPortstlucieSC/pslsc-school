/**
 * PSLSC Soccer School — landing (/school). Cablea la inscripción (planes de pago → checkout de Vivenu), la
 * ubicación, la carga opcional de analytics y el fade de las secciones. Config en config.js.
 *
 * 2026-12-22: se sacaron el intro con video (ahora el video va en una sección más abajo) y el formulario de
 * preinscripción (ahora se paga y se completan los datos en Vivenu). El código del form sigue en form.js y en el
 * historial de git por si vuelve; lo de abajo sobre ActiveCampaign aplica solo a ese form.
 *
 * Envío: POST directo (fetch) a proc.php de ActiveCampaign, con los mismos campos que mandaría su
 * embed (ver buildPostPairs en form.js y los tokens en config.js). No se carga ningún JS de AC: el
 * embed de AC manda el form inyectando un <script> a su dominio, y eso lo bloquean Osano/bloqueadores
 * (bug real en el sitio del club, 24-09-2026). AC acepta el POST cross-origin y responde JSON:
 * {"action":"show_thank_you",...} o {"action":"show_error","data":{"message":...}}.
 */
import { CONFIG } from './config.js';
import { readUtms } from './form.js';

/* ---------- Analytics (opcional: solo si hay IDs en config.js) ---------- */

function loadScript(src) {
  const script = document.createElement('script');
  script.async = true;
  script.src = src;
  document.head.append(script);
}

function initAnalytics({ metaPixelId, ga4Id }) {
  if (metaPixelId && !window.fbq) {
    const fbq = function () {
      if (fbq.callMethod) fbq.callMethod.apply(fbq, arguments); else fbq.queue.push(arguments);
    };
    Object.assign(fbq, { push: fbq, loaded: true, version: '2.0', queue: [] });
    window.fbq = window._fbq = fbq;
    loadScript('https://connect.facebook.net/en_US/fbevents.js');
    window.fbq('init', metaPixelId);
    window.fbq('track', 'PageView');
  }
  if (ga4Id && !window.gtag) {
    window.dataLayer = window.dataLayer || [];
    window.gtag = function () { window.dataLayer.push(arguments); };
    loadScript(`https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(ga4Id)}`);
    window.gtag('js', new Date());
    window.gtag('config', ga4Id);
  }
}

/* ---------- Inscripción (planes → Vivenu) ---------- */

function money(value, currency) {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency, maximumFractionDigits: value % 1 ? 2 : 0 }).format(value);
}

// Lleva los UTM de la visita al link de Vivenu, para ver en Vivenu de qué campaña vino cada inscripción.
function withUtms(url) {
  try {
    const target = new URL(url);
    const utms = readUtms(window.location.search);
    Object.entries(utms).forEach(([key, value]) => { if (value && !target.searchParams.has(key)) target.searchParams.set(key, value); });
    return target.toString();
  } catch {
    return url;
  }
}

// Fuera del dominio de producción el botón va al checkout de prueba: desde dev nunca se llega a la venta real.
function plansForHost({ plans = [], productionHosts = [] }, host) {
  if (productionHosts.includes(host)) return plans;
  return plans.map((plan) => ({ ...plan, vivenuUrl: plan.vivenuTestUrl || '' }));
}

function initRegister(registration = {}) {
  const { currency = 'USD' } = registration;
  const plans = plansForHost(registration, window.location.hostname);
  const box = document.querySelector('[data-ss-reg]');
  if (!box) return;
  const list = box.querySelector('[data-ss-plans]');
  const button = box.querySelector('[data-ss-register]');
  const msg = box.querySelector('[data-ss-reg-msg]');
  if (!plans.length) { list.hidden = true; }
  if (plans.length === 1) list.classList.add('plans--single'); // un solo plan: tarjeta informativa, sin radio

  plans.forEach((plan, i) => {
    const label = document.createElement('label');
    label.className = 'plan';
    const price = typeof plan.price === 'number'
      ? `<span class="plan__price">${money(plan.price, currency)}<small>${plan.priceSuffix || ''}</small></span>`
      : '<span class="plan__price plan__price--soon">Price coming soon</span>';
    const save = typeof plan.savingsPct === 'number' && plan.savingsPct > 0
      ? `<span class="plan__save">Save ${plan.savingsPct}%</span>` : '';
    label.innerHTML = `<input type="radio" name="plan" value="${plan.id}"${i === 0 ? ' checked' : ''}>
      <span class="plan__body">
        <span class="plan__top"><span class="plan__name d">${plan.label}</span>${save}</span>
        <span class="plan__detail">${plan.detail || ''}</span>
        ${price}
      </span>`;
    list.append(label);
  });

  const current = () => plans.find((p) => p.id === (list.querySelector('input:checked') || {}).value) || plans[0];
  const sync = () => {
    const plan = current();
    const ready = Boolean(plan && plan.vivenuUrl);
    button.setAttribute('aria-disabled', String(!ready));
    button.classList.toggle('is-disabled', !ready);
    if (ready) button.href = withUtms(plan.vivenuUrl); else button.setAttribute('href', '#register');
    msg.textContent = ready ? '' : 'Registration opens soon.';
  };
  list.addEventListener('change', sync);
  sync();
  if (!plans.some((p) => p.vivenuUrl)) console.warn('[soccer-school] Sin links de Vivenu en config.js > registration: el botón queda deshabilitado.');

  button.addEventListener('click', (event) => {
    const plan = current();
    if (!plan || !plan.vivenuUrl) { event.preventDefault(); return; }
    const value = typeof plan.price === 'number' ? plan.price : undefined;
    if (typeof window.fbq === 'function') window.fbq('track', 'InitiateCheckout', { content_name: `Soccer School — ${plan.label}`, currency, value });
    if (typeof window.gtag === 'function') window.gtag('event', 'begin_checkout', { currency, value, items: [{ item_name: `Soccer School — ${plan.label}` }] });
  });
}

/* ---------- Dónde entrenamos ---------- */

function initLocation({ address, mapsUrl, mapsEmbedUrl } = {}) {
  const addr = document.querySelector('[data-ss-addr]');
  const link = document.querySelector('[data-ss-maps]');
  const map = document.querySelector('[data-ss-map]');
  if (addr && address) addr.textContent = address;
  if (link && mapsUrl) { link.href = mapsUrl; link.hidden = false; }
  if (map && /^https:\/\/www\.google\.com\/maps\/embed\?/.test(mapsEmbedUrl || '')) {
    const frame = document.createElement('iframe');
    frame.src = mapsEmbedUrl;
    frame.title = 'Map: The Farm';
    frame.loading = 'lazy';
    frame.referrerPolicy = 'no-referrer-when-downgrade';
    frame.allowFullscreen = true;
    map.append(frame);
    map.hidden = false;
  }
}

/* ---------- Movimiento ---------- */

// Titulares palabra por palabra e ítems escalonados; la coreografía está en school.css ("Movimiento"). Acá solo se
// parten los titulares [data-words] en <span class="w">, se marca cada sección cuando entra en pantalla (is-in) y
// el hero al cargar (page-in). Sin JS o con reduced motion no se parte nada y se ve todo quieto.
function initMotion() {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  if (!('IntersectionObserver' in window)) return;
  const root = document.documentElement;
  document.querySelectorAll('[data-words]').forEach((el) => {
    const words = el.textContent.trim().split(/\s+/);
    el.textContent = '';
    words.forEach((word, i) => {
      const span = document.createElement('span');
      span.className = 'w';
      span.style.setProperty('--i', i);
      span.textContent = word;
      el.append(span, ' ');
    });
  });
  root.classList.add('reveal-on');
  const io = new IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      if (!entry.isIntersecting) return;
      entry.target.classList.add('is-in');
      io.unobserve(entry.target);
    });
  }, { rootMargin: '0px 0px -10% 0px' });
  root.classList.add('page-in');
  document.querySelectorAll('[data-reveal]').forEach((section) => io.observe(section));
}

/* ---------- FAQ ---------- */

// Abre y cierra con animación de alto (<details> no lo anima solo). Con reduced motion queda el corte nativo.
function initFaq() {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches || !('animate' in Element.prototype)) return;
  document.querySelectorAll('.faq details').forEach((details) => {
    const summary = details.querySelector('summary');
    let anim = null;
    summary.addEventListener('click', (event) => {
      event.preventDefault();
      if (anim) anim.cancel();
      const opening = !details.open;
      const from = details.offsetHeight;
      if (opening) details.open = true;
      const border = details.offsetHeight - details.clientHeight;
      const to = opening ? details.offsetHeight : summary.offsetHeight + border;
      details.classList.toggle('is-closing', !opening);
      details.style.overflow = 'hidden';
      anim = details.animate({ height: [`${from}px`, `${to}px`] }, { duration: 280, easing: 'ease' });
      anim.onfinish = () => {
        details.open = opening;
        details.classList.remove('is-closing');
        details.style.overflow = '';
        anim = null;
      };
    });
  });
}

initRegister(CONFIG.registration);
initLocation(CONFIG.location);
initAnalytics(CONFIG.analytics);
initMotion();
initFaq();
