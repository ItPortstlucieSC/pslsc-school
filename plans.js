/** Tarjeta de una opción de pago (landing y formulario). Los montos salen de pricing.js. */
import { money, longDate } from './pricing.js';

export function planCopy(q) {
  if (q.plan === 'full') return { name: 'Pay in full', price: money(q.totalCents), detail: 'One payment. Best price.' };
  const dates = q.installmentDates.map((d) => longDate(d).replace(/, \d{4}$/, '')).join(' and ');
  return {
    name: `Enrollment + ${q.installmentCount} payments`,
    price: `${money(q.dueTodayCents)} today`,
    detail: `Then ${q.installmentCount} automatic payments of ${money(q.installmentCents)} on ${dates}. ${money(q.totalCents)} in total.`,
  };
}

export function planCard(q, { checked = false } = {}) {
  const { name, price, detail } = planCopy(q);
  const label = document.createElement('label');
  label.className = 'plan';
  const input = Object.assign(document.createElement('input'), { type: 'radio', name: 'plan', value: q.plan, defaultChecked: checked });
  const el = (cls, text) => Object.assign(document.createElement('span'), { className: cls, textContent: text });
  const body = el('plan__body', '');
  body.append(el('plan__name d', name), el('plan__price', price), el('plan__detail', detail));
  label.append(input, body);
  return label;
}
