/**
 * PSLSC Soccer School — config de la landing (/school).
 *
 * Es el ÚNICO archivo que hay que tocar para la inscripción (planes y links de Vivenu), la ubicación y analytics.
 * Desde 2026-12-22 no hay formulario propio: "Register now" lleva al checkout de Vivenu, donde el padre paga y
 * completa los datos. `activeCampaign` queda solo por si vuelve el formulario de preinscripción (form.js).
 */
export const CONFIG = {
  registration: {
    // Planes de pago (hoy uno solo). Cada uno va a su propio link de Vivenu (evento o tipo de ticket).
    //  - vivenuUrl vacío → ese plan se muestra pero el botón queda deshabilitado ("Registration opens soon").
    //  - price: número en USD (sin tax) o null → muestra "Price coming soon".
    //  - savingsPct: descuento del pago anual sobre pagar mes a mes (lo define Paulo). null = no se muestra.
    // El primero de la lista es el que viene elegido. Con un solo plan no se muestra el selector.
    currency: 'USD',
    // Solo en estos dominios el botón va a la venta real. En cualquier otro (preview de Vercel, dev, localhost) va al
    // checkout de prueba (vivenuTestUrl).
    productionHosts: ['soccer-school.portstluciesc.com'],
    plans: [
      {
        // Único plan (club, 2026-12-22): $250 cada 4 meses, cobro recurrente (suscripción de Vivenu "PSLSC Soccer School",
        // sub_plan_6b2ae591cf5f56b2a7803274, cada 4 meses con la tarjeta guardada). El precio puede cambiar.
        id: 'program-4m',
        label: 'Soccer School',
        detail: 'Billed every 4 months · Train 3 times a week',
        price: 250,
        priceSuffix: ' / 4 months',
        savingsPct: null,
        vivenuUrl: 'https://tickets.portstluciesc.com/event/pslsc-soccer-school-duu9hu',
        // Checkout de prueba de Vivenu ("Test checkout", modo preview): se usa fuera de productionHosts.
        vivenuTestUrl: 'https://tickets.portstluciesc.com/checkout/test-do-not-buy-pslsc-soccer-school-0ose74?testing=true&lang=en',
      },
    ],
  },
  location: {
    name: 'The Farm',
    address: '',     // ej. '1234 SW Example Rd, Port St. Lucie, FL 34987' — a confirmar
    mapsUrl: '',     // link "Compartir" de Google Maps
    mapsEmbedUrl: '',// Google Maps > Compartir > Insertar un mapa > el src del iframe (https://www.google.com/maps/embed?pb=...)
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
