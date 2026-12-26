/**
 * Precios y fechas de la Soccer School. ÚNICO lugar para cambiarlos: lo usan la landing, el formulario y el servidor.
 * El monto que se cobra lo calcula siempre el servidor con este mismo archivo; el navegador solo lo muestra.
 *
 * Montos en centavos y por chico. Las fechas son en hora de Florida.
 * Los precios también están escritos en las preguntas frecuentes de index.html: si cambian acá, cambiarlos ahí.
 *
 * Mientras `liveReady` sea false, el servidor no cobra con PayPal live. Pasarlo a true cuando estén aprobados los
 * precios. El deslinde del abogado está en waiver.js.
 */
export const PROGRAM = Object.freeze({
  id: 'soccer-school-2027',
  label: 'PSLSC Soccer School',
  season: 'January 11–May 10, 2027',
  termStarts: Object.freeze(['2027-01-11', '2027-02-11', '2027-03-11', '2027-04-11', '2027-05-11']),   // comienzo de cada mes, y el día siguiente al final
  contactEmail: 'contact@portstluciesc.com',
  currency: 'USD',
  liveReady: false,
  maxChildren: 5,
  minAge: 5,
  maxAge: 13,
  genders: Object.freeze(['Boy', 'Girl']),
  sizes: Object.freeze(['Youth XS', 'Youth S', 'Youth M', 'Youth L', 'Youth XL', 'Adult S']),
  jersey: Object.freeze({ name: 'training jersey', cents: 4499 }),   // obligatoria: incluida en el programa, aparte en el mensual
  // Sales tax de la camiseta, en las dos opciones: 6% Florida + 0,5% Martin County, donde se entrega (The Farm, Palm City). DR-15DSS 2027.
  salesTax: 0.065,
  siblingDiscount: 0.2,     // desde el segundo chico de la misma inscripción; no se aplica a la camiseta aparte
  programSpots: null,       // cupo del programa de 4 meses (cantidad de chicos). null = el servidor no lo corta
  program: Object.freeze({ cents: 39900 }),   // temporada completa, en UN pago
  month: Object.freeze({ cents: 13000 }),
  opensOn: '2026-12-01',
  // Desde este día no se toman inscripciones. Según los términos, todos empiezan el 11/1: para vender ingresos en febrero o
  // marzo el abogado tiene que definir fechas y precios. Además deja más de 10 días hasta el primer débito (11/2).
  closesOn: '2027-02-01',
});

/**
 * full  = programa de 4 meses, en un solo pago (sin cuotas: la camiseta va incluida y el club no quiere que se corte).
 * month = mes a mes: el padre elige cuántos meses. El primero se paga hoy, con la camiseta, y el resto se cobra solo.
 */
export const PLANS = Object.freeze(['full', 'month']);

/** Fecha 'YYYY-MM-DD' en Florida. */
export function floridaDate(ms = Date.now()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
}

export const MAX_MONTHS = PROGRAM.termStarts.length - 1;

/** Primer y último día que cubren `months` meses. Todos los plazos empiezan el mismo día (términos, sección 2). */
export function termCovered(months) {
  return { from: PROGRAM.termStarts[0], to: new Date(Date.parse(PROGRAM.termStarts[months]) - 86_400_000).toISOString().slice(0, 10) };
}

/** Precio de `n` chicos con el descuento por hermano desde el segundo. */
function withSiblings(cents, n) {
  return cents + Math.round(cents * (1 - PROGRAM.siblingDiscount)) * (n - 1);
}

/** Sales tax de `n` camisetas. Se cobra en las dos opciones. */
const jerseyTax = (n) => Math.round(n * PROGRAM.jersey.cents * PROGRAM.salesTax);

/** ¿Se toman inscripciones en esa fecha? */
export const isOpen = (date = floridaDate()) => PLANS.some((plan) => quote(plan, 1, date));

/**
 * Cotiza un plan. Devuelve null si no está disponible en esa fecha.
 *   months   meses a contratar (solo en 'month')
 *   jerseys  camisetas que se cobran en 'month': una por chico, menos los que ya la tienen
 * { plan, children, months, jerseys, jerseyCents, taxCents, currency, dueTodayCents, totalCents, installmentCents, installmentCount, installmentDates }
 */
export function quote(plan, children, date = floridaDate(), { months = 1, jerseys = children } = {}) {
  if (!PLANS.includes(plan) || !Number.isInteger(children) || children < 1 || children > PROGRAM.maxChildren) return null;
  if (date < PROGRAM.opensOn || date >= PROGRAM.closesOn) return null;
  const { currency } = PROGRAM;
  if (plan === 'full') {
    const taxCents = jerseyTax(children);
    const total = withSiblings(PROGRAM.program.cents, children) + taxCents;
    return { plan, children, months: MAX_MONTHS, jerseys: children, jerseyCents: 0, taxCents, currency, dueTodayCents: total, totalCents: total, installmentCents: 0, installmentCount: 0, installmentDates: [] };
  }
  if (!Number.isInteger(months) || months < 1 || months > MAX_MONTHS) return null;
  if (!Number.isInteger(jerseys) || jerseys < 0 || jerseys > children) return null;
  const month = withSiblings(PROGRAM.month.cents, children);
  const jerseyCents = jerseys * PROGRAM.jersey.cents;
  const taxCents = jerseyTax(jerseys);
  return {
    plan, children, months, jerseys, jerseyCents, taxCents, currency,
    dueTodayCents: month + jerseyCents + taxCents,
    totalCents: month * months + jerseyCents + taxCents,
    installmentCents: months > 1 ? month : 0,
    installmentCount: months - 1,
    installmentDates: PROGRAM.termStarts.slice(1, months),
  };
}

export function money(cents, currency = 'USD') {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency, minimumFractionDigits: cents % 100 ? 2 : 0 }).format(cents / 100);
}

export function longDate(date) {
  return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' }).format(new Date(`${date}T00:00:00Z`));
}

/** '$130 on February 11, 2027, and $130 on March 11, 2027' */
export function chargesText(q) {
  const items = q.installmentDates.map((d) => `${money(q.installmentCents)} on ${longDate(d)}`);
  return items.length > 1 ? `${items.slice(0, -1).join(', ')}, and ${items.at(-1)}` : items.join('');
}

/**
 * Autorización de pago que acepta el padre, y copia que recibe por correo. Texto del abogado ("Checkout Autopay
 * Authorization by Month Selection"): no cambiarlo. Con más de un chico solo cambian los montos y el plural de la camiseta.
 */
export function authorizationText(q) {
  const agent = 'Ebenezer Partnership LLC, solely as collection agent for Ebenezer Sports Academy LLC,';
  const many = q.jerseys > 1;
  const jerseys = many ? `${q.jerseys} required training jerseys` : 'one required training jersey';
  if (q.plan === 'full') {
    return `I authorize ${agent} to charge my selected payment method ${money(q.totalCents)} today for the January 11 - May 10, 2027 season. This total includes the ${money(q.totalCents - q.taxCents)} season price, which includes ${jerseys}, plus ${money(q.taxCents)} in sales tax on ${many ? 'those jerseys' : 'that jersey'}. This is a one-time payment. It does not authorize any future charges, including for the separately purchased game jersey${many ? 's' : ''}. Enrollment does not renew automatically.`;
  }
  const { from, to } = termCovered(q.months);
  const tuition = money(q.dueTodayCents - q.jerseyCents - q.taxCents);
  const extras = (taxOn) => (q.jerseys ? `, ${money(q.jerseyCents)} for ${jerseys}, and ${money(q.taxCents)} in sales tax on the ${taxOn}${many ? 's' : ''}` : '');
  if (q.months === 1) {
    return `I authorize ${agent} to charge my selected payment method ${money(q.totalCents)} today for enrollment from ${longDate(from).replace(/, \d{4}$/, '')} through ${longDate(to)}. This includes ${tuition} for tuition${extras('training jersey')}. This is a one-time payment and does not authorize any future charges, including for the separate game jersey. Enrollment does not renew automatically.`;
  }
  return `I agree to pay ${money(q.dueTodayCents)} today, which includes ${tuition} for my first month’s tuition${extras('jersey')}. I authorize ${agent} to charge my selected payment method ${chargesText(q)}, for the remaining tuition for the ${q.months} months I selected (${longDate(from)} through ${longDate(to)}). I understand that if I voluntarily withdraw, the remaining tuition for those months is still due, except as required by law. Automatic tuition payments end after the last listed charge. Enrollment does not renew automatically. This authorization does not cover the separate game jersey purchase.`;
}
