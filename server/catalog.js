/**
 * Catálogo de lo que se cobra. EL PRECIO LO DECIDE SIEMPRE EL SERVIDOR: el navegador solo manda qué producto y
 * cuántos chicos; nunca un monto. Mientras un producto tenga `open: false` o `unitAmountCents: null`, la API responde
 * "Registration is not open yet" (falla cerrado).
 *
 * PENDIENTE (specs del club): precio real, si es por chico o por familia, descuento por hermanos, edades y fecha de
 * referencia para calcular la edad. Hoy: inscripción única por chico, edades 5–13.
 */

export const CATALOG = Object.freeze({
  'registration-2027': Object.freeze({
    label: 'PSLSC Soccer School registration',
    open: false,                 // abrir cuando el club confirme precio y fechas
    unitAmountCents: null,       // ej. 15000 = USD 150.00 por chico
    currency: 'USD',
    perChild: true,
    maxChildren: 4,
    minAge: 5,
    maxAge: 13,
    ageReferenceDate: null,      // 'YYYY-MM-DD' (ej. inicio de temporada); null = la fecha del día
  }),
});

export class CatalogError extends Error {}

export function getProduct(productId, catalog = CATALOG) {
  if (typeof productId !== 'string' || !Object.prototype.hasOwnProperty.call(catalog, productId)) return null;
  return catalog[productId];
}

/** Monto en centavos (entero) a cobrar. Lanza CatalogError si el producto no está abierto o mal configurado. */
export function quote(productId, childrenCount, catalog = CATALOG) {
  const p = getProduct(productId, catalog);
  if (!p) throw new CatalogError('unknown_product');
  if (!p.open || !Number.isInteger(p.unitAmountCents) || p.unitAmountCents <= 0) throw new CatalogError('not_open');
  if (!Number.isInteger(childrenCount) || childrenCount < 1 || childrenCount > p.maxChildren) {
    throw new CatalogError('bad_children');
  }
  const amountCents = p.perChild ? p.unitAmountCents * childrenCount : p.unitAmountCents;
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0 || amountCents > 1_000_000) throw new CatalogError('bad_amount');
  return { amountCents, currency: p.currency, description: p.label.slice(0, 127) };
}

/** Centavos -> string de PayPal ("150.00"). Solo enteros: nunca se hacen cuentas con decimales. */
export function centsToValue(cents) {
  if (!Number.isSafeInteger(cents) || cents < 0) throw new CatalogError('bad_amount');
  const s = String(cents).padStart(3, '0');
  return `${s.slice(0, -2)}.${s.slice(-2)}`;
}

/** String de PayPal ("150.00") -> centavos. Devuelve null si el formato no es exacto. */
export function valueToCents(value) {
  if (typeof value !== 'string' || !/^\d{1,7}\.\d{2}$/.test(value)) return null;
  return Number(value.replace('.', ''));
}
