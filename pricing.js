/**
 * Precios y fechas de la Soccer School. ÚNICO lugar para cambiarlos: lo usan la landing, el formulario y el servidor.
 * El monto que se cobra lo calcula siempre el servidor con este mismo archivo; el navegador solo lo muestra.
 *
 * Montos en centavos y por chico. Las fechas son en hora de Florida.
 * Los precios también están escritos en las preguntas frecuentes de index.html: si cambian acá, cambiarlos ahí.
 *
 * Mientras `liveReady` sea false, el servidor no cobra con PayPal live. Pasarlo a true cuando estén aprobados los
 * precios y el texto de RELEASE.
 */
export const PROGRAM = Object.freeze({
  id: 'soccer-school-2027',
  label: 'PSLSC Soccer School',
  season: 'January–May 2027',
  startsOn: '2027-01-11',
  endsOn: '2027-05-15',     // ningún mes puede terminar después de este día (mitad de mayo, a confirmar)
  currency: 'USD',
  liveReady: false,
  maxChildren: 5,
  minAge: 5,
  maxAge: 13,
  genders: Object.freeze(['Boy', 'Girl']),
  sizes: Object.freeze(['Youth XS', 'Youth S', 'Youth M', 'Youth L', 'Youth XL', 'Adult S']),
  jersey: Object.freeze({ name: 'yellow training jersey', cents: 4499 }),   // obligatoria: incluida en el programa, aparte en el mensual
  // Sales tax de la camiseta aparte: 6% Florida + 0,5% Martin County, donde se entrega (The Farm, Palm City). DR-15DSS 2027.
  salesTax: 0.065,
  siblingDiscount: 0.2,     // desde el segundo chico de la misma inscripción; no se aplica a la camiseta aparte
  programSpots: null,       // cupo del programa de 4 meses (cantidad de chicos). null = el servidor no lo corta
  program: Object.freeze({ cents: 39900, until: '2027-02-01' }),   // 4 meses en UN pago; se vende hasta el día antes de `until`
  month: Object.freeze({ cents: 13000 }),
  opensOn: '2026-12-01',
});

/**
 * Deslinde médico y de responsabilidad. BORRADOR: reemplazar por el texto que apruebe el abogado antes de cobrar en vivo.
 * Se guarda tal cual en cada inscripción, así queda constancia de qué aceptó cada padre.
 */
export const RELEASE = 'I confirm that my child is physically fit to take part in soccer activities. I understand that soccer involves a risk of injury, I accept that risk on my child’s behalf, and I release Port St. Lucie SC and its staff from liability to the extent permitted by law. I have listed any medical condition the coaches should know about.';

/**
 * full  = programa de 4 meses, en un solo pago (sin cuotas: la camiseta va incluida y el club no quiere que se corte).
 * month = mes a mes: el padre elige cuántos meses. El primero se paga hoy, con la camiseta, y el resto se cobra solo.
 */
export const PLANS = Object.freeze(['full', 'month']);

/** Fecha 'YYYY-MM-DD' en Florida. */
export function floridaDate(ms = Date.now()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
}

/**
 * Días de cobro del mensual: devuelve el comienzo de cada mes y, al final, el día en que se termina.
 * Arranca hoy, o en `startsOn` si todavía no empezó. Del 29 al 31 se cobra el 28, que existe en todos los meses.
 */
function monthStarts(date, months) {
  const from = date > PROGRAM.startsOn ? date : PROGRAM.startsOn;
  const [y, m, d] = from.split('-').map(Number);
  return [from, ...Array.from({ length: months }, (_, i) => new Date(Date.UTC(y, m + i, Math.min(d, 28))).toISOString().slice(0, 10))];
}

/** Primer y último día que cubren `months` meses contratados en `date`: { from, to } */
export function monthsCovered(date, months) {
  const starts = monthStarts(date, months);
  return { from: starts[0], to: new Date(Date.parse(starts.at(-1)) - 86_400_000).toISOString().slice(0, 10) };
}

/** Cuántos meses se pueden contratar en `date` sin pasar de `endsOn`. */
export function maxMonths(date = floridaDate()) {
  let n = 0;
  while (monthsCovered(date, n + 1).to <= PROGRAM.endsOn) n += 1;
  return n;
}

/** Precio de `n` chicos con el descuento por hermano desde el segundo. */
function withSiblings(cents, n) {
  return cents + Math.round(cents * (1 - PROGRAM.siblingDiscount)) * (n - 1);
}

/** ¿Se toman inscripciones en esa fecha? */
export const isOpen = (date = floridaDate()) => PLANS.some((plan) => quote(plan, 1, date));

/**
 * Cotiza un plan. Devuelve null si ese plan no está disponible en esa fecha.
 *   months   meses a contratar (solo en 'month')
 *   jerseys  camisetas que se cobran en 'month': una por chico, menos los que ya la tienen de un mes anterior
 * { plan, children, months, jerseys, currency, dueTodayCents, totalCents, installmentCents, installmentCount, installmentDates, covers }
 */
export function quote(plan, children, date = floridaDate(), { months = 1, jerseys = children } = {}) {
  if (!PLANS.includes(plan) || !Number.isInteger(children) || children < 1 || children > PROGRAM.maxChildren) return null;
  if (date < PROGRAM.opensOn) return null;
  const { currency } = PROGRAM;
  if (plan === 'full') {
    if (date >= PROGRAM.program.until) return null;
    const total = withSiblings(PROGRAM.program.cents, children);
    return { plan, children, months: 4, jerseys: children, currency, dueTodayCents: total, totalCents: total, installmentCents: 0, installmentCount: 0, installmentDates: [], covers: null };
  }
  if (!Number.isInteger(months) || months < 1 || months > maxMonths(date)) return null;
  if (!Number.isInteger(jerseys) || jerseys < 0 || jerseys > children) return null;
  const month = withSiblings(PROGRAM.month.cents, children);
  const jerseyCents = jerseys * PROGRAM.jersey.cents;
  const taxCents = Math.round(jerseyCents * PROGRAM.salesTax);
  const extras = jerseyCents + taxCents;
  return {
    plan, children, months, jerseys, jerseyCents, taxCents, currency,
    dueTodayCents: month + extras,
    totalCents: month * months + extras,
    installmentCents: months > 1 ? month : 0,
    installmentCount: months - 1,
    installmentDates: monthStarts(date, months).slice(1, -1),
    covers: monthsCovered(date, months),
  };
}

export function money(cents, currency = 'USD') {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency, minimumFractionDigits: cents % 100 ? 2 : 0 }).format(cents / 100);
}

export function longDate(date) {
  return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' }).format(new Date(`${date}T00:00:00Z`));
}

/** 'a', 'a and b', 'a, b, and c' */
export const listText = (items) => new Intl.ListFormat('en-US').format(items);

/** Texto que el padre acepta antes de pagar. El servidor guarda este mismo texto como constancia. */
export function acceptanceText(q) {
  const price = q.plan === 'month' ? ` (${money(q.jerseyCents)} plus ${money(q.taxCents)} sales tax)` : '';
  const jerseys = q.jerseys ? `, including ${q.jerseys} ${PROGRAM.jersey.name}${q.jerseys > 1 ? 's' : ''}${price}` : '';
  if (q.plan === 'full') return `I agree to pay ${money(q.totalCents)} today for the full four-month program${jerseys}. This is a one-time payment and it does not renew.`;
  const period = `${q.months === 1 ? 'one month' : `${q.months} months`}, from ${longDate(q.covers.from)} to ${longDate(q.covers.to)}`;
  if (q.months === 1) return `I agree to pay ${money(q.totalCents)} today for ${period}${jerseys}. This is a one-time payment and it does not renew.`;
  const payments = q.installmentCount === 1 ? 'one automatic payment' : `${q.installmentCount} automatic payments`;
  return `I am registering for ${period}. I agree to pay ${money(q.dueTodayCents)} today${jerseys}, and I authorize ${payments} of ${money(q.installmentCents)} on ${listText(q.installmentDates.map(longDate))} (${money(q.totalCents)} in total). Payments stop after that and do not renew.`;
}
