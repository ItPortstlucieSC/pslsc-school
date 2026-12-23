# Inscripción y pagos de la Soccer School (PayPal)

La inscripción se completa y se paga en `/register`. Hay dos opciones, por chico:

| Opción | Hoy | Después | Total |
|---|---|---|---|
| Pago único | $250 | nada | $250 |
| Matrícula + 2 cuotas | $100 | $85 el 1/2 y $85 el 1/3 | $270 |

**Son montos de prueba.** Precios, fechas, proporcional por mes de ingreso y cierre se cambian solo en `pricing.js`.
Mientras `liveReady` sea `false`, el servidor no cobra con PayPal live.

## Cómo se sabe que el padre pagó

La página nunca lo decide sola. PayPal abre su ventana encima de `/register` y, al cerrarse, el servidor le pregunta a
PayPal si cobró. Solo con ese "sí" aparece la confirmación.

| Qué pasa | Quién lo resuelve |
|---|---|
| Paga y vuelve normal | `/api/checkout/confirm`, en el momento |
| Paga y cierra la página, o se corta internet | Webhook de PayPal. Si vuelve a entrar, la página lo reconoce y le muestra su confirmación |
| PayPal tarda en cobrar | `/confirmation` sigue consultando y pide que no pague de nuevo |
| Tampoco llegó el webhook | Cron diario (`/api/cron/reconcile`) |
| Cierra PayPal sin pagar | Queda `pending`, no se le confirma nada. Puede volver a intentar |
| Intenta pagar dos veces al mismo chico | El servidor lo frena: ya está inscripto |
| El monto cobrado no coincide | Queda en `review`, nunca confirmado |

Cada cobro se guarda una sola vez, por su ID de PayPal, aunque el aviso llegue repetido.

## Estados (`school_registrations.status`)

`pending` formulario sin pagar · `active` matrícula paga, faltan cuotas · `paid` todo pago · `past_due` falló una cuota ·
`cancelled` cortó los pagos antes de terminar · `review` mirar a mano · `refunded` / `reversed` · `failed` / `expired`.
Tienen lugar: `active`, `paid` y `past_due`.

## Talles para el preencargo de ropa
En el SQL Editor de Supabase (cuenta solo a los chicos con lugar):
```sql
select c->>'gender' as gender, c->>'size' as size, count(*)
from public.school_registrations, jsonb_array_elements(children) as c
where status in ('active', 'paid', 'past_due')
group by 1, 2 order by 1, 2;
```

## ActiveCampaign

Un contacto por mail, con el padre, **todos** sus chicos y el estado del pago. Se carga al completar el formulario y se
actualiza con cada cambio. Además queda una nota con el detalle. Hasta 5 chicos por mail en campos propios.

- Campos: los crea `node --env-file=.env.local tools/ac-setup.mjs` (una vez).
- Etiquetas para las automatizaciones: `Soccer School 2027 - Form submitted`, `- Enrolled` y `- Payment issue`.
- Con PayPal sandbox las etiquetas llevan `TEST - ` adelante, así una prueba no dispara los mails reales.

## Archivos

- `pricing.js` precios y fechas · `register.*` formulario y pago · `confirmation.*` estado · `checkout.js` botones de PayPal.
- `api/` rutas · `server/handlers.js` la lógica · `server/paypal.js`, `server/activecampaign.js`, `server/db.js` clientes.
- `supabase/school-payments.sql` base (se puede correr más de una vez) · `tools/tests/` tests (`npm test`).

## Puesta en marcha

1. **Base:** correr `supabase/school-payments.sql` en el SQL Editor de Supabase (pslsc).
2. **PayPal:** app en developer.paypal.com y un webhook a `https://<dominio>/api/paypal/webhook` con estos eventos:
   `CHECKOUT.ORDER.APPROVED`, `PAYMENT.CAPTURE.COMPLETED`, `.DENIED`, `.DECLINED`, `.REFUNDED`, `.REVERSED`,
   `PAYMENT.SALE.COMPLETED`, `.REFUNDED`, `.REVERSED`, `BILLING.SUBSCRIPTION.ACTIVATED`, `.CANCELLED`, `.SUSPENDED`,
   `.EXPIRED`, `.PAYMENT.FAILED`.
3. **Variables en Vercel:** las de `.env.example`. En Preview van las de sandbox; las previews rechazan `live`.
4. **ActiveCampaign:** correr `tools/ac-setup.mjs` y crear a mano la lista `Soccer School 2027 - Enrolled` (sin ella no sale el mail de bienvenida).
5. **Probar** en la preview de la rama con una cuenta personal de sandbox.
6. **Live:** app y webhook de la cuenta Business del club, `PAYPAL_ENV=live` en Production y `liveReady: true`.

El plan de cuotas de PayPal se crea solo la primera vez y su ID queda en `school_settings`.

## Pendientes

- Del club: precios, fechas de cuotas, fin del período, proporcional, descuento por hermanos, cancelaciones y reembolsos.
- Automatizaciones en ActiveCampaign (bienvenida y cuota rechazada).
- Ciclo abril a abril.
