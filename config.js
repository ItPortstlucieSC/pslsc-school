/** Ubicación y analytics. Precios y fechas: pricing.js. Claves: variables de Vercel (ver docs/payments.md). */
export const CONFIG = {
  location: {
    name: 'The Farm',
    address: '6155 SW Leighton Farm Ave, Palm City, FL 34990',
    mapsUrl: 'https://maps.app.goo.gl/BHBpasYJQgXeWCm3A',
    mapsEmbedUrl: 'https://www.google.com/maps/embed?pb=!1m18!1m12!1m3!1d14200!2d-80.2969013!3d27.1338283!2m3!1f0!2f0!3f0!3m2!1i1024!2i768!4f13.1!3m3!1m2!1s0x88dec34257ef93af%3A0xc0853f89bd70b9b6!2s6155%20SW%20Leighton%20Farm%20Ave%2C%20Palm%20City%2C%20FL%2034990!5e0!3m2!1sen!2sus',
  },
  analytics: {
    metaPixelId: '1148178920880972', // Meta/Facebook Pixel del club (pasado por Agustín Sastre, 2026-10-28). Vacío = no se carga
    gtmId: 'GTM-M7RHZWPF',           // Google Tag Manager. GA4 y Google Ads se configuran adentro. Vacío = no se carga. En /register no va (ver register.js)
  },
};
