/** Tarjeta de una opción de pago (landing y formulario). Los montos salen de pricing.js. */
import { PROGRAM, MAX_MONTHS, money, quote } from './pricing.js';

export function planCopy(q) {
  const siblings = q.children > 1 ? ` ${PROGRAM.siblingDiscount * 100}% sibling discount applied.` : '';
  const each = q.children > 1 ? ' each' : '';
  if (q.plan === 'full') {
    const save = quote('month', q.children, undefined, { months: MAX_MONTHS }).totalCents - q.totalCents;
    return { name: 'Full season', badge: 'Limited spots', price: `${money(q.totalCents - q.taxCents)} + tax`, detail: `One payment. Required training jersey included. Sales tax applies only to the jersey (${money(q.taxCents)}). Save ${money(save)} compared to paying for 4 months.${siblings}` };
  }
  const month = q.totalCents - q.jerseyCents - q.taxCents;   // la tarjeta muestra la cotización de un mes
  const jersey = q.jerseys ? ` Training jersey not included. It is mandatory and paid with the first month: ${money(PROGRAM.jersey.cents)}${each} + tax.` : '';
  return { name: 'Monthly', price: `${money(month)} per month`, detail: `Choose from 1 to ${MAX_MONTHS} months.${jersey}${siblings}` };
}

export function planCard(q, { checked = false } = {}) {
  const { name, badge, price, detail } = planCopy(q);
  const label = document.createElement('label');
  label.className = 'plan';
  const input = Object.assign(document.createElement('input'), { type: 'radio', name: 'plan', value: q.plan, defaultChecked: checked });
  const el = (cls, text) => Object.assign(document.createElement('span'), { className: cls, textContent: text });
  const body = el('plan__body', '');
  const top = el('plan__top', '');
  top.append(el('plan__name d', name));
  if (badge) top.append(el('plan__save', badge));
  body.append(top, el('plan__price', price), el('plan__detail', detail));
  label.append(input, body);
  return label;
}
