/** Centavos (enteros) <-> string de PayPal ("150.00"). Nunca se hacen cuentas con decimales. */
export function centsToValue(cents) {
  if (!Number.isSafeInteger(cents) || cents < 0) throw new RangeError('bad_amount');
  const s = String(cents).padStart(3, '0');
  return `${s.slice(0, -2)}.${s.slice(-2)}`;
}

/** Devuelve null si el formato no es exacto. */
export function valueToCents(value) {
  if (typeof value !== 'string' || !/^\d{1,7}(\.\d{1,2})?$/.test(value)) return null;
  const [whole, dec = ''] = value.split('.');
  return Number(whole) * 100 + Number(dec.padEnd(2, '0'));
}
