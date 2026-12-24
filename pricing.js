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
  season: 'January–April 2027',
  startsOn: '2027-01-11',
  currency: 'USD',
  liveReady: false,
  maxChildren: 5,
  minAge: 5,
  maxAge: 13,
  genders: Object.freeze(['Boy', 'Girl']),
  sizes: Object.freeze(['Youth XS', 'Youth S', 'Youth M', 'Youth L', 'Youth XL', 'Adult S']),
  jersey: Object.freeze({ name: 'yellow training jersey', cents: 4499 }),   // incluida en el programa de 4 meses; opcional en el mes suelto
  siblingDiscount: 0.2,     // desde el segundo chico de la misma inscripción; no se aplica a la camiseta suelta
  programSpots: null,       // cupo del programa de 4 meses (cantidad de chicos). null = el servidor no lo corta
  // Programa de 4 meses: se puede empezar hasta el día antes de `until`. En cuotas: la primera hoy y el resto en `later`.
  program: Object.freeze({ cents: 39900, until: '2027-02-01', later: Object.freeze(['2027-02-01', '2027-03-01', '2027-04-01']) }),
  month: Object.freeze({ cents: 13000 }),   // un mes suelto, desde la inscripción (o desde `startsOn` si todavía no empezó)
  opensOn: '2026-12-01',
  closesOn: '2027-04-12',   // desde este día no se toman inscripciones: un mes suelto ya se pasaría del período
});

/**
 * Deslinde médico y de responsabilidad. BORRADOR: reemplazar por el texto que apruebe el abogado antes de cobrar en vivo.
 * Se guarda tal cual en cada inscripción, así queda constancia de qué aceptó cada padre.
 */
export const RELEASE = 'I confirm that my child is physically fit to take part in soccer activities. I understand that soccer involves a risk of injury, I accept that risk on my child’s behalf, and I release Port St. Lucie SC and its staff from liability to the extent permitted by law. I have listed any medical condition the coaches should know about.';

/** full = programa de 4 meses en un pago · installments = programa en 4 pagos · month = un mes suelto */
export const PLANS = Object.freeze(['full', 'installments', 'month']);

/** Fecha 'YYYY-MM-DD' en Florida. */
export function floridaDate(ms = Date.now()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
}

/** Primer y último día que cubre un mes suelto comprado en `date`: { from, to } */
export function monthCovered(date) {
  const from = date > PROGRAM.startsOn ? date : PROGRAM.startsOn;
  const [y, m, d] = from.split('-').map(Number);
  const lastOfNext = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();   // 31 de enero -> 28 de febrero
  const next = d > lastOfNext ? Date.UTC(y, m, lastOfNext + 1) : Date.UTC(y, m, d);
  return { from, to: new Date(next - 86_400_000).toISOString().slice(0, 10) };
}

/** Precio de `n` chicos con el descuento por hermano desde el segundo. */
function withSiblings(cents, n) {
  return cents + Math.round(cents * (1 - PROGRAM.siblingDiscount)) * (n - 1);
}

/** ¿Se toman inscripciones en esa fecha? */
export const isOpen = (date = floridaDate()) => PLANS.some((plan) => quote(plan, 1, date));

/**
 * Cotiza un plan. Devuelve null si ese plan no está disponible en esa fecha.
 * `jerseys` = camisetas que se suman al mes suelto (en el programa vienen incluidas, una por chico).
 * { plan, children, jerseys, currency, dueTodayCents, totalCents, installmentCents, installmentCount, installmentDates, covers }
 */
export function quote(plan, children, date = floridaDate(), jerseys = 0) {
  if (!PLANS.includes(plan) || !Number.isInteger(children) || children < 1 || children > PROGRAM.maxChildren) return null;
  if (!Number.isInteger(jerseys) || jerseys < 0 || jerseys > children) return null;
  if (date < PROGRAM.opensOn || date >= PROGRAM.closesOn) return null;
  const base = { plan, children, currency: PROGRAM.currency, installmentCents: 0, installmentCount: 0, installmentDates: [], covers: null };
  if (plan === 'month') {
    const total = withSiblings(PROGRAM.month.cents, children) + jerseys * PROGRAM.jersey.cents;
    return { ...base, jerseys, dueTodayCents: total, totalCents: total, covers: monthCovered(date) };
  }
  const { cents, until, later } = PROGRAM.program;
  if (date >= until) return null;
  const total = withSiblings(cents, children);
  if (plan === 'full') return { ...base, jerseys: children, dueTodayCents: total, totalCents: total };
  const each = Math.floor(total / (later.length + 1));
  return {
    ...base, jerseys: children,
    dueTodayCents: total - each * later.length,   // si no divide justo, los centavos van en el primer pago
    totalCents: total, installmentCents: each, installmentCount: later.length, installmentDates: [...later],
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
  const jerseys = q.jerseys ? `, including ${q.jerseys} ${PROGRAM.jersey.name}${q.jerseys > 1 ? 's' : ''}` : '';
  if (q.plan === 'month') return `I agree to pay ${money(q.totalCents)} today for one month, from ${longDate(q.covers.from)} to ${longDate(q.covers.to)}${jerseys}. This is a one-time payment and it does not renew.`;
  if (q.plan === 'full') return `I agree to pay ${money(q.totalCents)} today for the full four-month program${jerseys}. This is a one-time payment and it does not renew.`;
  return `I agree to pay ${money(q.dueTodayCents)} today for the full four-month program${jerseys}, and I authorize ${q.installmentCount} automatic payments of ${money(q.installmentCents)} on ${listText(q.installmentDates.map(longDate))} (${money(q.totalCents)} in total). Payments stop after that and do not renew.`;
}
