/** Tarjeta de una opción de pago (landing y formulario). Los montos salen de pricing.js. */
import { PROGRAM, money, quote, maxMonths } from './pricing.js';

export function planCopy(q) {
  const siblings = q.children > 1 ? ` ${PROGRAM.siblingDiscount * 100}% sibling discount applied.` : '';
  if (q.plan === 'full') {
    const monthly = quote('month', q.children, undefined, { months: 4 });   // null si ya no quedan 4 meses para comparar
    const save = monthly ? ` Save ${money(monthly.totalCents - q.totalCents)} compared to paying monthly.` : '';
    return { name: 'Four-month program', badge: 'Limited spots', price: money(q.totalCents), detail: `One payment. Yellow training jersey${q.children > 1 ? 's' : ''} included.${save}${siblings}` };
  }
  const max = maxMonths();
  const month = q.totalCents - q.jerseyCents - q.taxCents;   // la tarjeta muestra la cotización de un mes
  const jersey = q.jerseys ? ` Training jersey not included. It is mandatory and paid with the first month: ${money(PROGRAM.jersey.cents)}${q.children > 1 ? ' each' : ''} + tax.` : '';
  return { name: 'Monthly', price: `${money(month)} per month`, detail: `${max > 1 ? `Choose from 1 to ${max} months.` : 'One month.'}${jersey}${siblings}` };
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
