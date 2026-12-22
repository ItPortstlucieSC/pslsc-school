# Pagos de la Soccer School (PayPal)

Cobro único de inscripción con PayPal (botones en la landing: PayPal y tarjeta). Las cuotas mensuales se cobran por
otro lado y no pasan por acá. **Estado:** arquitectura, endpoints, base y tests listos. Faltan las specs del club
(precio, por chico o por familia, descuentos, edades) y el formulario de inscripción en la landing.

## Cómo funciona

```
Landing (checkout.js + SDK de PayPal)        API (Vercel Functions, /api)                 PayPal          Supabase (pslsc)
──────────────────────────────────────       ─────────────────────────────────            ──────          ─────────────────
1. Click en PayPal → valida el form
2. createOrder ─── POST /api/checkout/create ─► valida, calcula el monto ──────────────────────────────► school_registrations
                                                (catálogo del servidor)                                    (pending)
                                               ─► crea la orden (custom_id = inscripción,─► orden
                                                  invoice_id único, PayPal-Request-Id)
   ◄── orderId ────────────────────────────────
3. El padre paga en el popup de PayPal
4. onApprove ──── POST /api/checkout/capture ──► captura (PayPal-Request-Id) ─────────────► captura
                                               ◄─ verifica COMPLETED + monto + moneda + custom_id
                                               ─► school_mark_paid (atómica, idempotente) ───────────────► paid + capture_id
   ◄── { status: 'paid', reference } ─────────
                                    Respaldos: POST /api/paypal/webhook (firma verificada con PayPal)
                                               GET  /api/cron/reconcile  (Vercel Cron, Bearer CRON_SECRET)
```

Estados de una inscripción: `pending` → `paid` · `failed` (PayPal rechazó) · `expired` (nunca se aprobó, 3 h) ·
`review` (algo no coincidió: revisar a mano) · `refunded` / `reversed` (reembolso / contracargo).

## Por qué es robusto

| Riesgo | Cómo se cubre |
|---|---|
| Alguien manda un monto menor desde el navegador | El navegador no manda montos. El servidor cotiza con `server/catalog.js` y verifica que la captura de PayPal tenga exactamente ese monto, esa moneda y esa inscripción (`custom_id`). Si no coincide → `review`, nunca `paid`. |
| Cobrar dos veces (doble click, reintento, red que se corta) | `PayPal-Request-Id` fijo por inscripción en crear y capturar; `invoice_id` único (PayPal rechaza un segundo cobro); `school_mark_paid` bloquea la fila y es idempotente. |
| El padre paga y cierra el navegador antes de confirmar | Webhook `CHECKOUT.ORDER.APPROVED` / `PAYMENT.CAPTURE.COMPLETED` y la conciliación diaria completan la inscripción. |
| Webhooks falsos | Firma verificada con la API de PayPal (`verify-webhook-signature` + `PAYPAL_WEBHOOK_ID`), cert solo de `*.paypal.com`. Cada evento se procesa una vez (`school_webhook_events`). |
| Guardar el ID equivocado (pasó en ticket deposits) | Se guardan los dos: `paypal_order_id` y `paypal_capture_id` (el de la captura es el que sirve para reembolsos). |
| Acceso a los datos de menores | Tablas con RLS y sin permisos para la clave pública; solo el servidor con `service_role`. La API nunca devuelve datos personales (solo la referencia). |
| Funciones que cualquiera puede llamar (pasó en la Luca Cup) | Las funciones de estado (`school_mark_paid`, `school_set_status`, …) solo las ejecuta `service_role`. `paid` solo se alcanza por `school_mark_paid`. |
| Bots / abuso | Rate limit por IP y por mail en la base, honeypot, y Cloudflare Turnstile opcional (`TURNSTILE_SECRET`). |
| Configuración incompleta en producción | `server/config.js` falla cerrado: sin variables, `PAYPAL_ENV` explícito (`sandbox`/`live`), orígenes exactos https. |
| Errores que filtran información | Mensajes públicos fijos; detalles solo en los logs, con mails enmascarados y sin secretos. |
| Carga alta | Funciones sin estado (escalan solas), token de PayPal cacheado por instancia, timeouts en cada llamada, reintentos solo idempotentes, índices en la base. |

Guías aplicadas: `security-best-practices` (frontend JS + servidor Node), `insecure-defaults`,
`supabase-postgres-best-practices` (RLS, privilegios).

## Archivos

- `api/checkout/create.js`, `api/checkout/capture.js`, `api/paypal/webhook.js`, `api/cron/reconcile.js`: rutas.
- `server/`: lógica (`handlers.js`), PayPal (`paypal.js`), base (`db.js`), validación, catálogo, config, HTTP, logs.
- `checkout.js`: botones de PayPal para la landing (`mountPayPalCheckout`).
- `supabase/school-payments.sql`: tablas y funciones (idempotente).
- `dev/checkout-sandbox.html`: página para probar con sandbox (no se publica).
- `tools/tests/payments.test.mjs`: 34 tests (`npm test`), sin red.

## Puesta en marcha

1. **Base:** correr `supabase/school-payments.sql` en el SQL Editor de Supabase (pslsc).
2. **PayPal sandbox:** en developer.paypal.com → Apps & Credentials → Sandbox → Create App. Copiar Client ID y Secret.
   En la app → Webhooks → Add webhook: `https://<dominio>/api/paypal/webhook` con los eventos
   `CHECKOUT.ORDER.APPROVED`, `PAYMENT.CAPTURE.COMPLETED`, `PAYMENT.CAPTURE.PENDING`, `PAYMENT.CAPTURE.DENIED`,
   `PAYMENT.CAPTURE.DECLINED`, `PAYMENT.CAPTURE.REFUNDED`, `PAYMENT.CAPTURE.REVERSED`. Copiar el Webhook ID.
3. **Variables en Vercel** (Settings → Environment Variables; ver `.env.example`): `PAYPAL_ENV`, `PAYPAL_CLIENT_ID`,
   `PAYPAL_CLIENT_SECRET`, `PAYPAL_WEBHOOK_ID`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `ALLOWED_ORIGINS`,
   `CRON_SECRET`. En Preview, sandbox; en Production, live (cuando el club lo apruebe).
4. **Catálogo:** poner el precio en `server/catalog.js` (`unitAmountCents`) y `open: true`.
5. **Probar:** `vercel dev` con `.env.local` de sandbox y abrir `/dev/checkout-sandbox.html`. Pagar con una cuenta
   personal de sandbox y con la tarjeta de prueba de PayPal. Ver en Supabase: `pending` → `paid` con `paypal_capture_id`.
6. **Live:** app de PayPal Live (cuenta business del club), otro webhook apuntando a producción, `PAYPAL_ENV=live`.

**Cron:** en el plan Hobby de Vercel los cron jobs corren una vez por día (`vercel.json`: 11:17 UTC). En Pro se puede
pasar a cada 15 minutos (`*/15 * * * *`). El webhook es el respaldo principal; el cron es el de última instancia.

## Operación

- Ver pagos: `select status, count(*) from school_registrations group by 1;`
- Lo que hay que revisar a mano: `select * from school_registrations where status = 'review';` y su historial en
  `school_payment_events`.
- Reembolsos: se hacen desde PayPal; el webhook pasa la inscripción a `refunded`.

## Pendientes (specs del club)

- Precio, por chico o por familia, descuento por hermanos, edades y fecha de referencia → `server/catalog.js`.
- Campos del formulario (además de padre, ZIP, chicos y consentimiento) → `server/validate.js` + tabla.
- Mail de confirmación (ActiveCampaign o Resend) al pasar a `paid`.
- Texto legal / bases que acepta el padre (`consent.rulesAccepted`).
- CSP de la landing cuando se integre el checkout (permitir `www.paypal.com`, `*.paypal.com`, `*.paypalobjects.com`).
- Retención de datos: cuánto tiempo se guardan los datos de los chicos.
