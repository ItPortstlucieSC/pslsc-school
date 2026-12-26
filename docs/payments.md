# Inscripción y pagos de la Soccer School (PayPal)

La inscripción se completa y se paga en `/register`. Hay dos opciones, por chico:

| Opción | Hoy | Después | Camiseta amarilla |
|---|---|---|---|
| Programa de 4 meses | $399, en un solo pago | nada | incluida |
| Mensual, de 1 a 4 meses | $130 + $44.99 + $2.92 de tax = $177.91 | $130 cada mes elegido; termina solo | obligatoria, en el primer pago |

- El programa no se vende en cuotas: la camiseta va incluida y podrían cortar los pagos después de recibirla.
- Mensual: un mes es un pago único; dos o más, una suscripción de PayPal con cantidad fija de cobros. Corre desde el día de la
  inscripción (o desde el 11/1) y no puede pasar de `endsOn` (15/5). Al terminar, el chico puede volver a inscribirse, y si ya
  tiene la camiseta no se le cobra de nuevo.
- Sales tax: solo sobre la camiseta del mensual, 6,5% (`salesTax`; Florida 6% + Martin County 0,5%, donde se entrega).
- Hermanos en la misma inscripción: 20% desde el segundo chico, sin tocar la camiseta aparte.
- El programa se vende hasta el 31/1. Precios, fechas, cupo (`programSpots`) y deslinde (`RELEASE`) se cambian en `pricing.js`;
  los precios están además en las preguntas frecuentes de `index.html`.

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

## Medir compras (Meta)

La URL de compra confirmada es `/payment-confirmed`. Solo se llega si PayPal cobró, y el Pixel carga recién ahí. La página ya
manda el evento `Purchase` con el monto, una vez por inscripción: no agregar otro `Purchase` por URL, porque se cuenta doble.

## Estados (`school_registrations.status`)

`pending` formulario sin pagar · `active` primer mes pago, faltan meses · `paid` todo pago · `past_due` falló una cuota ·
`cancelled` cortó los pagos antes de terminar · `review` mirar a mano · `refunded` / `reversed` · `failed` / `expired`.
Tienen lugar: `active`, `paid` y `past_due`.

## Talles para el preencargo de ropa
En el SQL Editor de Supabase (cuenta solo a los chicos con lugar):
```sql
select c->>'gender' as gender, c->>'size' as size, count(*) as children,
       count(*) filter (where (c->>'jersey')::boolean) as yellow_jerseys
from public.school_registrations, jsonb_array_elements(children) as c
where status in ('active', 'paid', 'past_due')
group by 1, 2 order by 1, 2;
```

## Sales tax cobrado (para declarar)
Camisetas del plan mensual cobradas, por mes. Revisar aparte los reembolsos.
```sql
select date_trunc('month', p.created_at) as month, count(*) as jerseys,
       count(*) * 44.99 as jersey_sales, round(count(*) * 44.99 * 0.065, 2) as sales_tax
from public.school_registrations r, jsonb_array_elements(r.children) as c,
     lateral (select min(created_at) as created_at from public.school_payments where registration_id = r.id and status = 'completed') p
where r.plan = 'month' and (c->>'jersey')::boolean and p.created_at is not null
group by 1 order by 1;
```

## Datos médicos
Quedan solo en Supabase: no van a ActiveCampaign ni a los mails.
```sql
select c->>'firstName' as first_name, c->>'lastName' as last_name, c->>'medical' as medical, parent_phone
from public.school_registrations, jsonb_array_elements(children) as c
where status in ('active', 'paid', 'past_due') and c->>'medical' is not null;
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

- Del abogado: texto de `RELEASE`, cancelaciones y reembolsos.
- Del club: cantidad de cupos, link de WhatsApp (`WHATSAPP_URL` en Vercel), dirección de The Farm.
- Automatizaciones en ActiveCampaign (bienvenida y cuota rechazada).
- Ciclo abril a abril.
