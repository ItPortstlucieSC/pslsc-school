/** Dibuja los textos legales (waiver.js y terms.js) en /waiver y /registration-terms. */
import { WAIVER_BODY, WAIVER_NOTICE } from './waiver.js';
import { TERMS } from './terms.js';

const TAG = { title: 'h1', heading: 'h2', subheading: 'h3', text: 'p', strong: 'p', item: 'li' };
const make = (tag, className, ...kids) => { const el = document.createElement(tag); el.className = className; el.append(...kids); return el; };

function table([head, ...rows]) {
  const cells = (row, tag) => make('tr', '', ...row.map((text) => make(tag, '', text)));
  return make('div', 'legal-doc__table', make('table', '', make('thead', '', cells(head, 'th')), make('tbody', '', ...rows.map((r) => cells(r, 'td')))));
}

function draw(blocks) {
  const box = document.createDocumentFragment();
  let list = null;
  for (const [type, text, lead = 0] of blocks) {
    if (type === 'item') {
      if (!list) { list = make('ul', ''); box.append(list); }
      list.append(make('li', '', text));
      continue;
    }
    list = null;
    if (type === 'table') box.append(table(text));
    else if (lead) box.append(make('p', '', make('strong', '', text.slice(0, lead)), text.slice(lead)));
    else box.append(make(TAG[type], type === 'strong' ? 'legal-doc__strong' : '', text));
  }
  return box;
}

const doc = document.querySelector('[data-legal]');
if (doc.dataset.legal === 'waiver') doc.append(draw(WAIVER_BODY), make('div', 'legal-doc__notice', ...WAIVER_NOTICE.map((text) => make('p', '', text))));
else doc.append(draw(TERMS));
document.querySelector('[data-print]').addEventListener('click', () => window.print());
