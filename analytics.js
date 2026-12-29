/** UTM de la visita, Pixel de Meta y Google Tag Manager (solo si hay IDs en config.js). Lo usan la landing, el formulario y /thank-you. */

const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'];

/** UTM presentes en la query string (recortados a 200 caracteres; los vacíos se omiten). */
export function readUtms(search) {
  const params = new URLSearchParams(search);
  return Object.fromEntries(UTM_KEYS.map((key) => [key, (params.get(key) || '').trim().slice(0, 200)]).filter(([, value]) => value));
}

function loadScript(src) {
  const script = document.createElement('script');
  script.async = true;
  script.src = src;
  document.head.append(script);
}

export function initAnalytics({ metaPixelId, gtmId }) {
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
  if (gtmId && !window.gtag) {
    window.dataLayer = window.dataLayer || [];
    window.gtag = function () { window.dataLayer.push(arguments); };
    loadScript(`https://www.googletagmanager.com/gtm.js?id=${encodeURIComponent(gtmId)}`);
    window.gtag('js', new Date());
  }
}

/** Evento de compra/intención en Meta y en Google Tag Manager (ecommerce de GA4). `id` evita contarlo dos veces. */
export function track(metaEvent, gaEvent, { cents, currency = 'USD', name, id }) {
  const value = cents / 100;
  window.fbq?.('track', metaEvent, { content_name: name, currency, value }, id ? { eventID: id } : undefined);
  window.dataLayer?.push({ event: gaEvent, ecommerce: { currency, value, transaction_id: id, items: [{ item_name: name, price: value, quantity: 1 }] } });
}
