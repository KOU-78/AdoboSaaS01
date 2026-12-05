# AdoboSaas en Vercel

Este paquete es AdoboSaas adaptado a **Vercel + Supabase**:

- `public/` — las webs (landing, `/admin`, `/app/<restaurante>`, carta pública). Las sirve Vercel como archivos estáticos.
- `api/[...path].js` — **una sola función serverless** que arranca los 5 microservicios (identidad, tenants, restaurante, soporte e inventario) dentro de la misma instancia y reparte todo `/api/*` con el gateway.
- `services/`, `packages/` — el mismo código de la app (arquitectura hexagonal, sin cambios de lógica).
- `supabasecompletocompleto.sql` — el esquema completo de la base (se ejecuta una vez en Supabase).
- La base de datos es **Supabase (PostgreSQL)**. SQLite no existe en Vercel (no hay disco persistente).

## 1. Prepara Supabase

1. Si ya usas la app en tu PC con Supabase, el esquema ya existe y está al día: salta al paso 2. Si es un proyecto nuevo, abre **SQL Editor** y ejecuta completo `supabasecompletocompleto.sql` (con «Run», no «Run and enable RLS»).
2. Copia la cadena del **Transaction pooler**: botón **Connect → Transaction pooler** (puerto **6543**, host `aws-…pooler.supabase.com`, usuario `postgres.<id-del-proyecto>`).
   - Es la única opción adecuada para serverless: admite muchas conexiones a la vez. La directa (`db.<id>.supabase.co`) solo tiene IPv6 y la «Session pooler» (5432) solo permite 15 clientes en total.
   - La app detecta el puerto 6543 y trabaja sin depender de la sesión (cada consulta lleva su esquema explícito) y sin ejecutar DDL al arrancar.

## 2. Despliega

Vercel **no recibe ZIP directo**: descomprime y usa una de estas vías.

**A) Con la CLI (la más rápida)**

```powershell
npm i -g vercel
cd carpeta-descomprimida
vercel login
vercel            # primera vez: crea el proyecto (Framework: Other; el resto, por defecto)
```

Carga las variables (ver sección 3) en *Project → Settings → Environment Variables*, o con `vercel env add NOMBRE production`, y publica:

```powershell
vercel --prod
```

**B) Con GitHub**: sube esta carpeta a un repositorio **privado**, en vercel.com **Add New → Project → Import**, añade las variables y pulsa **Deploy**.

### Región de la función

`vercel.json` fija la región **pdx1 (Portland)**, la más cercana a Supabase `us-west-2` (Oregón). Si tu proyecto de Supabase está en otra región (lo ves en el host del pooler: `aws-0-<región>.pooler.supabase.com`), cambia `regions` por la de Vercel más cercana: `iad1` (Virginia) para `us-east-1`, `gru1` (São Paulo) para `sa-east-1`, `fra1` (Frankfurt) para `eu-central-1`. Función y base cerca = respuestas más rápidas.

## 3. Variables de entorno

Están descritas en `.env.example`. Son obligatorias: `DATABASE_URL`, `JWT_SECRET`, `INTERNAL_KEY`, `SUPERADMIN_EMAIL`, `SUPERADMIN_PASSWORD`. Recomendada: `CRON_SECRET`.

- `JWT_SECRET` e `INTERNAL_KEY`: valores largos y aleatorios, distintos entre sí.
- El superadmin solo se crea si la base no tiene ninguno. Si ya existe (por tu instalación local), se conserva el actual.
- Si falta alguna variable, la API responde `503 CONFIG` indicando cuáles.

## 4. Verifica

1. Abre `https://TU-PROYECTO.vercel.app/` → debe cargar la landing con los planes.
2. `https://TU-PROYECTO.vercel.app/api/tenants/public/plans` → lista JSON de planes.
3. `https://TU-PROYECTO.vercel.app/admin` → entra con el superadmin.
4. `https://TU-PROYECTO.vercel.app/app/<slug-del-restaurante>`.

## 5. Qué cambia respecto a ejecutarlo en tu PC (importante)

| Tema | En Vercel |
|---|---|
| **Primera petición tras inactividad** | Arranque en frío de 2–4 s (se levantan los 5 servicios y se conectan a la base). |
| **Tareas periódicas** (ciclo de cobro, cola de inventario, monitoreo) | Una función serverless no puede tener temporizadores permanentes. Corren mientras la instancia está activa y además las dispara `/api/cron` (`vercel.json`: **una vez al día** porque el plan Hobby solo permite crons diarios; en plan Pro cámbialo a `* * * * *`). |
| **Cocina en tiempo real (SSE)** | La conexión se corta a los ~60 s y el navegador se reconecta. Si hay varias instancias, los eventos de una no llegan a las otras por SSE: el respaldo de **consulta cada 5 s** de la pantalla de cocina mantiene todo al día. |
| **Límite de peticiones** | Se aplica por instancia (no global). Para un límite global haría falta Redis/Upstash. |
| **Datos locales** | No hay disco: todo vive en Supabase. Las fotos del menú son URL externas. |
| **Plan Hobby** | Es para uso personal no comercial; para un negocio real corresponde un plan Pro. |

## 6. Solución de problemas

- **`503 CONFIG … Faltan variables`** → añade las variables y vuelve a desplegar (*Redeploy*).
- **`El esquema "…" no existe en la base`** → ejecuta `supabasecompletocompleto.sql` en el SQL Editor de Supabase.
- **`ENOTFOUND` o `max clients reached`** → estás usando la conexión directa o la Session pooler: cambia a la **Transaction pooler** (puerto 6543).
- **`password authentication failed`** → revisa usuario (`postgres.<id>`) y la clave; codifica en URL los caracteres especiales.
- **Registros de la función**: Vercel → proyecto → *Logs*.
