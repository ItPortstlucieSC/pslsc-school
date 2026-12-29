# Inscripción y pagos de la Soccer School (PayPal)

La inscripción se completa y se paga en `/register`. Hay dos opciones, por chico:

| Opción | Hoy | Después | Camiseta de entrenamiento |
|---|---|---|---|
| Temporada completa | $399 + $2.92 de tax = $401.92, en un solo pago | nada | incluida |
| Mensual, de 1 a 4 meses | $130 + $44.99 + $2.92 de tax = $177.91 | $130 el 11/2, 11/3 y 11/4, según los meses | obligatoria, en el primer pago |

- La temporada no se vende en cuotas: la camiseta va incluida y podrían cortar los pagos después de recibirla.
- Mensual: un mes es un pago único; dos o más, una suscripción de PayPal con cantidad fija de cobros. El primer pago es un
  cargo inicial aparte (`setup_fee`); los débitos programados son todos del mismo importe, y si uno falla no se suma al siguiente.
- Todos los plazos empiezan el 11/1 (términos, sección 2). Se vende hasta el 31/1 (`closesOn`): para ingresos en febrero o
  marzo el abogado tiene que definir fechas y precios.
- Sales tax: solo sobre la camiseta, 6,5% (`salesTax`; Florida 6% + Martin County 0,5%, donde se entrega).
- Cada chico paga el precio completo: no hay descuento por hermanos.
- Precios, fechas y cupo (`programSpots`) se cambian en `pricing.js`; los precios están además en las preguntas frecuentes de
  `index.html` y en `terms.js`.

Se cobra de verdad cuando `PAYPAL_ENV=live` en las variables de Production de Vercel.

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
| Intenta pagar dos veces al mismo chico | El servidor lo frena, también si tenía dos pestañas abiertas (pagos únicos) |
| El monto cobrado no coincide | Queda en `review`, nunca confirmado |

Cada cobro se guarda una sola vez, por su ID de PayPal, aunque el aviso llegue repetido.

## Medir compras (Meta)

La página de gracias es `/thank-you` y la puede abrir cualquiera. Al padre lo manda ahí `/confirmation` cuando PayPal cobró, con
`?ref=`. Solo con un pago confirmado muestra el detalle y manda el evento `Purchase` con el monto, una vez por inscripción. Medir
con `Purchase` y no por URL: abrir la página a mano también cuenta como visita.

## Estados (`school_registrations.status`)

`pending` formulario sin pagar · `active` primer mes pago, faltan meses · `paid` todo pago · `past_due` falló una cuota ·
`cancelled` cortó los pagos antes de terminar · `review` mirar a mano · `refunded` / `reversed` · `failed` / `expired`.
Tienen lugar: `active`, `paid` y `past_due`.

La base es una sola para pruebas y producción. Las inscripciones hechas con PayPal sandbox se guardan con
`program = 'soccer-school-2027-test'` y nunca se mezclan con las reales: no ocupan cupo, no bloquean a nadie y el cron de
producción no las toca. Las consultas de abajo cuentan solo las reales.

## Talles para el preencargo de ropa
En el SQL Editor de Supabase (cuenta solo a los chicos con lugar):
```sql
select c->>'gender' as gender, c->>'size' as size, count(*) as children,
       count(*) filter (where (c->>'jersey')::boolean) as yellow_jerseys
from public.school_registrations, jsonb_array_elements(children) as c
where program = 'soccer-school-2027' and status in ('active', 'paid', 'past_due')
group by 1, 2 order by 1, 2;
```

## Sales tax cobrado (para declarar)
Camisetas por opción y por mes. Revisar aparte los reembolsos.
```sql
select date_trunc('month', p.created_at) as month, r.plan, count(*) as jerseys,
       count(*) * 44.99 as jersey_sales, round(count(*) * 44.99 * 0.065, 2) as sales_tax
from public.school_registrations r, jsonb_array_elements(r.children) as c,
     lateral (select min(created_at) as created_at from public.school_payments where registration_id = r.id and status = 'completed') p
where r.program = 'soccer-school-2027' and (c->>'jersey')::boolean and p.created_at is not null
group by 1, 2 order by 1, 2;
```

## Textos legales
Son del abogado y van tal cual. Si manda otra versión: cambiar el texto y la versión (`WAIVER_VERSION` / `TERMS_VERSION`).

| Texto | Archivo | Se lee en | Dónde se acepta |
|---|---|---|---|
| Waiver | `waiver.js` | `/waiver` | Paso 1: la casilla es la firma electrónica, para cada chico de la lista |
| Registration Terms and Refund Policy | `terms.js` | `/registration-terms` | Paso 2, casilla obligatoria |
| Autorización de pago (una por opción) | `authorizationText()` en `pricing.js` | paso 2 | Paso 2, casilla aparte |

El servidor no crea el pago si falta alguna. En `consent` quedan versión, fecha, IP y el texto de la autorización; el texto
exacto de cada versión queda en `school_settings`. El aviso en mayúsculas del waiver no se puede achicar (Florida 744.301).

## Correos a los padres
Los manda el servidor por Resend. Textos y diseño en `server/emails.js`; cada uno sale una sola vez y, si falla, lo reintenta el
cron. No van por ActiveCampaign, que no le escribe a quien se dio de baja.

| Correo | Cuándo | Quién |
|---|---|---|
| Confirmación, con la copia de la autorización (Regulación E) | Al pagar | Todos |
| Aviso de cobro | 14 días antes. Al que se anotó hace menos de 3 días, cuando los cumple | 2 a 4 meses |
| Pago recibido | Después de cada cobro automático | 2 a 4 meses |
| Pago no completado | Cuando PayPal no pudo cobrar un mes | 2 a 4 meses |
| Fin de la inscripción | 5 días antes de que termine | Mensual |
| Recordatorio de que falta pagar | Entre 1 y 2 días después de completar el formulario. Uno solo por mail en toda la temporada, y nunca si ya pagó algo o tiene un pago en proceso | Los que no pagaron |

A quién ya se le mandó el recordatorio, y cuándo:
```sql
select split_part(key, ':', 4) as mail, left(value, 10) as enviado
from public.school_settings where key like 'email:unpaid:%' order by value desc;
```

Ver todos en un mail propio: `node --env-file=.env.local tools/email-samples.mjs mi@mail.com`

## Consultas de control
```sql
-- Firmas del waiver
select p->>'name' as participant, p->>'birthDate' as birth_date, w->'guardian'->>'name' as signed_by,
       w->'guardian'->>'relationship' as relationship,
       concat_ws(', ', p->>'address', p->>'city', p->>'state', p->>'zip') as address, p->>'phone' as phone, p->>'email' as email,
       w->>'signedAt' as signed_at, w->>'version' as version, w->>'ip' as ip
from public.school_registrations r, lateral (select r.consent->'waiver' as w) x, jsonb_array_elements(w->'participants') as p
where r.program = 'soccer-school-2027' and r.status in ('active', 'paid', 'past_due') order by 1;

-- Pagaron y NO les salió el correo de confirmación (tiene que dar vacío)
select r.id, r.parent_email, r.created_at from public.school_registrations r
where r.program = 'soccer-school-2027' and r.status in ('active', 'paid', 'past_due')
  and not exists (select 1 from public.school_settings s where s.key = 'authorization_email:' || r.id);
```

## Datos médicos
Quedan solo en Supabase: no van a ActiveCampaign ni a los mails.
```sql
select c->>'firstName' as first_name, c->>'lastName' as last_name, c->>'medical' as medical, parent_phone
from public.school_registrations, jsonb_array_elements(children) as c
where program = 'soccer-school-2027' and status in ('active', 'paid', 'past_due') and c->>'medical' is not null;
```

## ActiveCampaign

Un contacto por mail, con el padre, **todos** sus chicos, el plan, el estado del pago y las constancias del waiver y los términos.
Si el mail ya existía (ticket deposit, tryouts, etc.) se completa ese mismo contacto, sin tocar lo que tenía. Se carga al completar el formulario y se
actualiza con cada cambio. Además queda una nota con el detalle. Hasta 5 chicos por mail en campos propios.

- Campos: los crea `node --env-file=.env.local tools/ac-setup.mjs` (cada vez que se suma un campo).
- Etiquetas para las automatizaciones: `Soccer School 2027 - Form submitted`, `- Enrolled` y `- Payment issue`.
- Con PayPal sandbox las etiquetas llevan `TEST - ` adelante, así una prueba no dispara los mails reales.

## Archivos

- `pricing.js` precios y fechas · `register.*` formulario y pago · `confirmation.*` estado · `checkout.js` botones de PayPal.
- `api/` rutas · `server/handlers.js` la lógica · `server/paypal.js`, `server/activecampaign.js`, `server/db.js`, `server/mailer.js` clientes · `server/emails.js` correos.
- `supabase/school-payments.sql` base (se puede correr más de una vez) · `tools/tests/` tests (`npm test`).

## Puesta en marcha

1. **Base:** correr `supabase/school-payments.sql` en el SQL Editor de Supabase (pslsc).
2. **PayPal:** app en developer.paypal.com y un webhook a `https://<dominio>/api/paypal/webhook` con estos eventos:
   `CHECKOUT.ORDER.APPROVED`, `PAYMENT.CAPTURE.COMPLETED`, `.DENIED`, `.DECLINED`, `.REFUNDED`, `.REVERSED`,
   `PAYMENT.SALE.COMPLETED`, `.REFUNDED`, `.REVERSED`, `BILLING.SUBSCRIPTION.ACTIVATED`, `.CANCELLED`, `.SUSPENDED`,
   `.EXPIRED`, `.PAYMENT.FAILED`.
3. **Variables en Vercel:** las de `.env.example`. En Preview van las de sandbox; las previews rechazan `live`.
4. **ActiveCampaign:** correr `tools/ac-setup.mjs` y crear a mano la lista `Soccer School 2027 - Enrolled` (sin ella no se puede escribir a los inscriptos desde AC).
5. **Probar** en la preview de la rama con una cuenta personal de sandbox.
   Una sola vez, antes de salir: separar las pruebas viejas, que se guardaron como reales.
   ```sql
   update public.school_registrations set program = 'soccer-school-2027-test' where program = 'soccer-school-2027';
   ```
6. **Live:** app y webhook de la cuenta Business del club y `PAYPAL_ENV=live` en Production.

El plan de cuotas de PayPal se crea solo la primera vez y su ID queda en `school_settings`.

## Pendientes

- Del abogado: ingresos después de enero.
- Del club: cantidad de cupos y link de WhatsApp (`WHATSAPP_URL` en Vercel), opcionales; qué tiene que llevar cada chico.
- En ActiveCampaign: pausar "Soccer School 2027 - Welcome" (la reemplaza el correo de confirmación) y dejar activa "- Payment issue".
- Definir cuánto tiempo se guardan los formularios que nunca se pagaron (tienen datos de menores).
- Ciclo abril a abril.
