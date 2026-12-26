/**
 * PSLSC Soccer School — landing (/school). Cablea la inscripción (opciones de pago → /register), la
 * ubicación, la carga opcional de analytics y el fade de las secciones. Config en config.js.
 *
 * 2026-12-22: se sacaron el intro con video (ahora el video va en una sección más abajo) y el formulario de
 * preinscripción. El código de ese form sigue en form.js por si vuelve; lo de abajo sobre ActiveCampaign aplica solo
 * a él. La inscripción con pago está en register.js.
 *
 * Envío: POST directo (fetch) a proc.php de ActiveCampaign, con los mismos campos que mandaría su
 * embed (ver buildPostPairs en form.js y los tokens en config.js). No se carga ningún JS de AC: el
 * embed de AC manda el form inyectando un <script> a su dominio, y eso lo bloquean Osano/bloqueadores
 * (bug real en el sitio del club, 24-09-2026). AC acepta el POST cross-origin y responde JSON:
 * {"action":"show_thank_you",...} o {"action":"show_error","data":{"message":...}}.
 */
import { CONFIG } from './config.js';
import { initAnalytics } from './analytics.js';
import { quote, PLANS } from './pricing.js';
import { planCard } from './plans.js';

/* ---------- Inscripción (opciones de pago → /register) ---------- */

function initRegister() {
  const box = document.querySelector('[data-ss-reg]');
  if (!box) return;
  const list = box.querySelector('[data-ss-plans]');
  const button = box.querySelector('[data-ss-register]');
  const quotes = PLANS.map((plan) => quote(plan, 1)).filter(Boolean);
  quotes.forEach((q, i) => list.append(planCard(q, { checked: i === 0 })));
  if (!quotes.length) {
    list.hidden = true;
    button.hidden = true;
    box.querySelector('[data-ss-reg-msg]').textContent = 'Registration for this period is closed.';
    return;
  }
  // Lleva la opción elegida y los UTM de la visita al formulario.
  const sync = () => {
    const params = new URLSearchParams(window.location.search);
    params.set('plan', list.querySelector('input:checked').value);
    button.href = `/register?${params}`;
  };
  list.addEventListener('change', sync);
  sync();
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
    map.replaceChildren(frame);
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

/* ---------- Video de fondo ---------- */

// Corre solo mientras está en pantalla. Con reduced motion queda el poster y el botón permite reproducirlo.
function initFilm() {
  const video = document.querySelector('[data-ss-film]');
  const toggle = document.querySelector('[data-ss-film-toggle]');
  if (!video || !toggle || !('IntersectionObserver' in window)) return;
  let wanted = !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  let visible = false;
  const sync = () => {
    toggle.dataset.state = wanted ? 'playing' : 'paused';
    toggle.setAttribute('aria-label', wanted ? 'Pause video' : 'Play video');
    if (wanted && visible) video.play().catch(() => { /* ahorro de batería: queda el poster */ }); else video.pause();
  };
  toggle.addEventListener('click', () => { wanted = !wanted; sync(); });
  toggle.hidden = false;
  new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; sync(); }, { rootMargin: '15% 0px' }).observe(video);
  sync();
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

initRegister();
initLocation(CONFIG.location);
initAnalytics(CONFIG.analytics);
initMotion();
initFilm();
initFaq();
