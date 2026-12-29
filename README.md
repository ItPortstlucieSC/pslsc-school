# pslsc-school — PSLSC Soccer School

Landing e inscripción con pago de la Soccer School (chicos de 5 a 13 años): `soccer-school.portstluciesc.com`.

Repo del club (`ItPortstlucieSC`), separado del sitio de WordPress. HTML, CSS y JS sin framework ni dependencias; la API son
funciones de Vercel. El repo es **público**: ninguna clave va en el código, solo en las variables de Vercel.

Ramas: `develop` (trabajo) → `main` (producción, solo con PR aprobado por la cuenta del club).

## Archivos

| Archivo | Qué hace |
|---|---|
| `index.html`, `school.js`, `school.css` | La landing. Colores y tipografías en `:root`; mobile-first, con el cambio a escritorio en 960px |
| `pricing.js` | **Precios, meses y fechas.** Lo usan la página y el servidor |
| `config.js`, `analytics.js` | Ubicación y Pixel de Meta. Google Tag Manager está en el `<head>` de `index.html` y `thank-you.html` |
| `register.*`, `checkout.js`, `plans.js`, `confirmation.*`, `thank-you.*` | Formulario, pago, espera de la confirmación y página de gracias |
| `waiver.*`, `terms.js`, `registration-terms.html`, `legal-view.js` | Textos legales |
| `api/`, `server/`, `supabase/` | API, lógica de pagos y base |
| `tools/` | Tests, alta de campos en ActiveCampaign y correos de ejemplo |
| `docs/soccer-school/` | Manual de marca, logo y portada |

**Pagos, base, correos y puesta en marcha: [docs/payments.md](docs/payments.md).**

## Uso

```bash
npm test                      # tests
python3 -m http.server 4321   # la landing en http://localhost:4321 (sin la API)
```

Todo junto se prueba en la preview de Vercel de cada rama, con PayPal de prueba.

## Marca

- Tipografías: el *Druk XCond* del manual es Trial y falta *Coolvetica*. Hoy van Druk Heavy y Proxima Nova, con licencia del club.
- El video de fondo (`assets/intro/loop-*`) es un corte del [video del club](https://www.youtube.com/watch?v=g9vyEQWpi3E).
- `assets/email-header.jpg` y `email-crest.png` son los logos de los correos: JPG y PNG porque Outlook no muestra webp.
