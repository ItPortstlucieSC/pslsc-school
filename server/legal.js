/** Constancia de los textos legales: qué versión se aceptó y el texto exacto, guardado una sola vez por versión. */
import { createHash } from 'node:crypto';
import { WAIVER_VERSION, WAIVER_BODY, WAIVER_NOTICE } from '../waiver.js';
import { TERMS_VERSION, TERMS } from '../terms.js';

const plain = (blocks) => blocks.map(([type, x]) => (type === 'table' ? x.map((row) => row.join(' | ')).join('\n') : x)).join('\n\n');

export const LEGAL = {
  waiver: { version: WAIVER_VERSION, text: `${plain(WAIVER_BODY)}\n\n${WAIVER_NOTICE.join('\n\n')}` },
  terms: { version: TERMS_VERSION, text: plain(TERMS) },
};

/** Devuelve { version, textKey }. La huella en la clave detecta si alguien cambia el texto sin cambiar la versión. */
export async function legalRecord(db, kind) {
  const { version, text } = LEGAL[kind];
  const textKey = `${kind}:${version}:${createHash('sha256').update(text).digest('hex').slice(0, 16)}`;
  if (!(await db.getSetting(textKey))) await db.initSetting(textKey, text);
  return { version, textKey };
}
