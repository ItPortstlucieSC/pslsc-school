/**
 * Precios y fechas de la Soccer School. ÚNICO lugar para cambiarlos: lo usan la landing, el formulario y el servidor.
 * El monto que se cobra lo calcula siempre el servidor con este mismo archivo; el navegador solo lo muestra.
 *
 * Montos en centavos y por chico. `terms` son los tramos según la fecha de inscripción (hora de Florida): vale el
 * último cuyo `from` ya pasó. installments: null = en ese tramo solo se ofrece el pago único.
 *
 * PENDIENTE del club: precios, fechas de cuotas, fin del período y proporcional. Son valores de prueba: mientras
 * `liveReady` sea false, el servidor no cobra con PayPal live.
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
  terms: Object.freeze([
    { from: '2026-12-01', fullCents: 25000, installments: { enrollmentCents: 10000, amountCents: 8500, count: 2, firstDate: '2027-02-01' } },
    // Ingreso en febrero: 3 de 4 meses.
    { from: '2027-02-01', fullCents: 18750, installments: { enrollmentCents: 10000, amountCents: 5125, count: 2, firstDate: '2027-03-01' } },
    // Marzo: 2 de 4. Abril: 1 de 4. Quedan pocos meses: solo pago único.
    { from: '2027-03-01', fullCents: 12500, installments: null },
    { from: '2027-04-01', fullCents: 6250, installments: null },
  ]),
  closesOn: '2027-05-01',   // desde este día no se toman inscripciones para este período
});

export const PLANS = Object.freeze(['full', 'installments']);

/** Fecha 'YYYY-MM-DD' en Florida. */
export function floridaDate(ms = Date.now()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
}

/** Suma meses a 'YYYY-MM-DD' (los días de cobro son 1 a 28, así que nunca se corre de mes). */
function addMonths(date, n) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 + n, d)).toISOString().slice(0, 10);
}

/**
 * Cotiza un plan. Devuelve null si ese plan no está disponible en esa fecha.
 * { plan, children, currency, dueTodayCents, totalCents, installmentCents, installmentCount, installmentDates }
 */
export function quote(plan, children, date = floridaDate(), program = PROGRAM) {
  if (!PLANS.includes(plan) || !Number.isInteger(children) || children < 1 || children > program.maxChildren) return null;
  if (date >= program.closesOn) return null;
  const term = program.terms.filter((t) => t.from <= date).pop();
  if (!term) return null;
  if (plan === 'full') {
    const total = term.fullCents * children;
    return { plan, children, currency: program.currency, dueTodayCents: total, totalCents: total, installmentCents: 0, installmentCount: 0, installmentDates: [] };
  }
  const i = term.installments;
  if (!i) return null;
  return {
    plan, children, currency: program.currency,
    dueTodayCents: i.enrollmentCents * children,
    totalCents: (i.enrollmentCents + i.amountCents * i.count) * children,
    installmentCents: i.amountCents * children,
    installmentCount: i.count,
    installmentDates: Array.from({ length: i.count }, (_, n) => addMonths(i.firstDate, n)),
  };
}

export function money(cents, currency = 'USD') {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency, minimumFractionDigits: cents % 100 ? 2 : 0 }).format(cents / 100);
}

export function longDate(date) {
  return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' }).format(new Date(`${date}T00:00:00Z`));
}

/** Texto que el padre acepta antes de pagar. El servidor guarda este mismo texto como constancia. */
export function acceptanceText(q) {
  if (q.plan === 'full') return `I agree to pay ${money(q.totalCents)} today. This is a one-time payment and it does not renew.`;
  const dates = q.installmentDates.map(longDate).join(' and ');
  return `I agree to pay ${money(q.dueTodayCents)} today, and I authorize ${q.installmentCount} automatic payments of ${money(q.installmentCents)} on ${dates} (${money(q.totalCents)} in total). Payments stop after that and do not renew.`;
}
