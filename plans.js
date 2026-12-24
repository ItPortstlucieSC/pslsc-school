/** Tarjeta de una opción de pago (landing y formulario). Los montos salen de pricing.js. */
import { PROGRAM, money, longDate, listText } from './pricing.js';

export function planCopy(q) {
  const jersey = q.children > 1 ? 'Yellow training jerseys included.' : 'Yellow training jersey included.';
  const siblings = q.children > 1 ? ` ${PROGRAM.siblingDiscount * 100}% sibling discount applied.` : '';
  if (q.plan === 'full') {
    return { name: 'Four-month program', badge: 'Limited spots', price: money(q.totalCents), detail: `One payment. ${jersey}${siblings}` };
  }
  if (q.plan === 'month') {
    return { name: 'One month', price: money(q.totalCents), detail: `One payment, no commitment. Training jersey sold separately (${money(PROGRAM.jersey.cents)}).${siblings}` };
  }
  const dates = listText(q.installmentDates.map((d) => longDate(d).replace(/, \d{4}$/, '')));
  return {
    name: `Four months, ${q.installmentCount + 1} payments`,
    price: `${q.installmentCount + 1} × ${money(q.installmentCents)}`,
    detail: `First payment today, then automatic payments on ${dates}. ${money(q.totalCents)} in total. ${jersey}${siblings}`,
  };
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
