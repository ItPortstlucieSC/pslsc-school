/**
 * PSLSC Soccer School — config de la landing (/school).
 *
 * Ubicación y analytics. Los precios y las fechas están en pricing.js; las claves, en las variables de Vercel
 * (ver docs/payments.md). `activeCampaign` queda solo por si vuelve el formulario de preinscripción (form.js).
 */
export const CONFIG = {
  location: {
    name: 'The Farm',
    address: '6155 SW Leighton Farm Ave, Palm City, FL 34990',
    mapsUrl: 'https://maps.app.goo.gl/BHBpasYJQgXeWCm3A',
    mapsEmbedUrl: 'https://www.google.com/maps/embed?pb=!1m18!1m12!1m3!1d14200!2d-80.2969013!3d27.1338283!2m3!1f0!2f0!3f0!3m2!1i1024!2i768!4f13.1!3m3!1m2!1s0x88dec34257ef93af%3A0xc0853f89bd70b9b6!2s6155%20SW%20Leighton%20Farm%20Ave%2C%20Palm%20City%2C%20FL%2034990!5e0!3m2!1sen!2sus',
  },
  activeCampaign: {
    // Subdominio de la cuenta (https://<account>.activehosted.com).
    account: 'portstluciesc',
    // Form "Soccer School — Pre-registration" (embed.php?id=16).
    formId: '16',
    // Campos ocultos del "full embed" de AC (u, f, s, c, m, act, v, or). Si se re-crea el form en AC,
    // copiarlos de nuevo del export "full embed".
    tokens: { u: '16', f: '16', s: '', c: '0', m: '0', act: 'sub', v: '2', or: '39a59b11-8728-45c1-aade-0197017a1444' },
    // Campo nuestro → `name` del campo en el form de AC (del export "full embed").
    fields: {
      parentName: 'fullname',   // campo estándar "Full Name" de AC
      email: 'email',           // campo estándar de AC
      zipCode: 'field[2]',      // campo de contacto "ZIP Code" (id 2) en el form 16
      kidsAges: 'field[54][]',  // checkbox "Kids' ages", opciones "5"…"13"
      consent: 'field[55][]',   // checkbox "Consent" (una sola opción, ver consentValue)
      utm_source: 'field[58]',
      utm_medium: 'field[56]',
      utm_campaign: 'field[57]',
      utm_content: 'field[59]',
      utm_term: 'field[60]',
    },
    // Valor exacto de la única opción del checkbox "Consent" en AC.
    consentValue: "I'm the parent or guardian and agree to be contacted about the Soccer School.",
  },
  analytics: {
    metaPixelId: '1148178920880972', // Meta/Facebook Pixel del club (pasado por Agustín Sastre, 2026-10-28). Vacío = no se carga
    ga4Id: '',                  // vacío = no se carga GA4 (formato 'G-XXXXXXX')
  },
};
