# ClimaGo SMN Worker

Worker de ClimaGo para consultas oficiales del SMN (CAP), radar oficial y notificaciones Web Push.

## Recursos Cloudflare necesarios para activar Push

1. `wrangler.toml` ya declara los bindings KV de producción y vista previa. Antes de desplegar, confirmar en Cloudflare que los IDs configurados existen y pertenecen a este proyecto; no crear ni reemplazar namespaces a ciegas.
2. En el entorno de producción del Worker, configurar:
   - `APP_ORIGIN`: origen canónico exacto de la PWA publicada, sin barra final.
   - `VAPID_SERVER_PUBLIC_KEY`: clave pública correspondiente a la privada.
   - `VAPID_SUBJECT`: contacto VAPID válido del propietario.
3. Cargar `VAPID_SERVER_PRIVATE_KEY` como Secret, nunca como variable pública ni dentro de Git:
   `npx wrangler secret put VAPID_SERVER_PRIVATE_KEY`
4. Instalar dependencias y validar:
   `npm install`
   `npm run check`
   `npx wrangler deploy --dry-run`
5. Desplegar solo después de confirmar los bindings, el origen y ambas claves VAPID:
   `npx wrangler deploy`

El Cron Trigger configurado ejecuta `scheduled()` cada 10 minutos (UTC). El proceso agrupa suscripciones por coordenadas, consulta el catálogo CAP, y solo envía avisos cuando la descarga de todos los documentos descubiertos fue completa. Un endpoint 404/410 elimina la suscripción vencida. Los identificadores de avisos enviados se conservan en KV para evitar duplicados.

## Endpoints

- `GET /?resource=health`: diagnóstico de recursos configurados.
- `GET /?resource=push-public-key`: clave pública para que la PWA pueda suscribirse.
- `POST /?resource=subscribe`: guarda `{ subscription, lat, lon, locationName }`.
- `POST /?resource=unsubscribe`: elimina la suscripción por `{ endpoint }`.
- `GET /?resource=alerts&lat=...&lon=...`: consulta CAP por ubicación.
- `GET /?resource=radar-snapshot` y `radar-tile`: conservan la respuesta actual del visor oficial SMN.

Las rutas de suscripción requieren el encabezado `Origin` igual a `APP_ORIGIN`. El Worker no envía notificaciones hasta que KV, el origen y ambas claves VAPID estén configurados.

## Alcance actual

La integración de la PWA para pedir permiso, ejecutar `PushManager.subscribe()`, registrar la suscripción y mostrar eventos `push` está implementada en la rama de validación del repositorio `juliorobb/Climago`, PR #14. Ambos PR siguen sin fusionar. La entrega real a un teléfono continúa pendiente hasta desplegar el Worker con sus variables y secretos correctos y completar una prueba de extremo a extremo en Android.

## Registro maestro de continuidad — Alertas oficiales SMN → CAP → Push → Android

Última actualización: 2026-12-24. Este registro conserva exactamente las seis etapas definidas por el propietario del proyecto. No ampliar, reducir ni reordenar el plan sin autorización expresa. Actualizar esta sección al cierre de cada intervención técnica. No almacenar secretos, tokens ni datos de suscripciones.

### Plan maestro y estado acumulativo

1. **Consolidación del estado actual** — EN EJECUCIÓN. Inventario de arquitectura, Workers, entornos, KV, secretos, VAPID y suscripciones. Verificado en repositorio: existen Worker principal, configuración de Preview y rama de integración independiente; configuración versionada declara KV productivo y KV Preview distintos. La rama `integration/push-cap-receiver` declara que su binding KV debe agregarse desde Cloudflare. Pendiente: comprobar recursos y secretos efectivos en Cloudflare y clave ligada a la suscripción Android.
2. **Configuración del receptor Push** — EN EJECUCIÓN / BLOQUEADA POR VERIFICACIÓN EXTERNA. Código del receptor implementa `push-public-key`, `subscribe`, `push-test` y almacenamiento mediante `ALERTS_KV`. Pendiente: verificar binding real, pareja VAPID desplegada y origen permitido en cada entorno.
3. **Integración CAP → Push** — EN EJECUCIÓN. El Worker receptor contiene ruta de ingesta CAP autenticada. Se detectaron contratos distintos entre versiones: `PREVIEW_INGEST_TOKEN` en `integration/push-cap-receiver` y `INGEST_TOKEN` en la rama candidata `push-notifications-infra`. Pendiente: certificar qué versión está desplegada y existencia/configuración de los secretos sin revelar valores.
4. **Pruebas funcionales** — PENDIENTE DE CIERRE. Deben probarse Alert, Update, Cancel, idempotencia, selección geográfica y envío correcto. No marcar como completada sin evidencias de ejecución.
5. **Integración con el SMN** — EN EJECUCIÓN. Existe workflow de actualización del catálogo oficial CAP en el repositorio de la aplicación. Pendiente: demostrar el recorrido efectivo desde el catálogo oficial hasta el receptor Push.
6. **Prueba final Android** — PENDIENTE. Objetivo de aceptación: recepción efectiva en Android de una alerta oficial del SMN, con evidencia del recorrido completo.

### Incidente activo: HTTP 403 de la prueba manual Push

- Cliente: aplicación Preview; petición identificada `POST /?resource=push-test`.
- Worker receptor configurado en el código inspeccionado: `push-notifications-infra-climago-smn`.
- La implementación inspeccionada valida `Origin` y, si no está permitido, devuelve HTTP 403 con `Origen no autorizado`.
- Si el servicio Push externo devuelve 403, esa implementación lo transforma en HTTP 502 hacia el cliente y comunica el estado externo. Por ello, un HTTP 403 observado directamente por el navegador es consistente con un rechazo del Worker por origen, pero falta el cuerpo/registro de la solicitud fallida para certificarlo.
- El código de la rama `fix/vapid-key-rotation-2026-12-17` en el PR #22 consulta la clave pública del Worker y compara `subscription.options.applicationServerKey`; propone renovar si difiere. No se ha ejecutado ni aprobado renovación alguna.
- PR #22: abierto, Draft, no fusionado. Head `fix/vapid-key-rotation-2026-12-17`, commit inspeccionado `e24a56c961538d5fd929f5e9d1c023c4a1acecf9`. No fusionar ni modificar `main`.
- La constante `PUSH_WORKER_URL` del código del PR apunta al Worker principal, no al Worker independiente de integración: aislamiento Preview/Producción no demostrado y probable configuración incorrecta.
- La clave pública versionada observada en configuraciones de Preview/integración coincide entre sí; no demuestra cuál está activa en Producción ni cuál está asociada a la suscripción Android.
- No se han inspeccionado valores de secretos ni se ha probado la presencia efectiva de `PREVIEW_INGEST_TOKEN` en Cloudflare.
- No se ha confirmado la vinculación KV efectiva del Worker independiente desde el panel Cloudflare.

### Evidencia y referencias de código revisadas

- Repositorio de Worker: `juliorobb/climago-smn-worker`.
- Repositorio de aplicación: `juliorobb/Climago`.
- Rama de documentación/continuidad: `integration/cap-worker-decoupled`.
- Rama del receptor independiente inspeccionada: `integration/push-cap-receiver`.
- Rama de la configuración candidata del Worker principal inspeccionada: `push-notifications-infra`.
- PR #22: https://github.com/juliorobb/Climago/pull/22 (abierto, Draft, no fusionado).
- Workflow CAP de la aplicación: `.github/workflows/smn-alerts-refresh.yml` en `main`.
- Archivos revisados: `worker.js`, `wrangler.toml`, `app.js`, `preview/app.js`, workflow CAP y README de integración.
- No se han realizado cambios de código funcional, secretos, KV, suscripciones ni despliegues durante esta auditoría. Esta actualización es exclusivamente documental.

### Registro de tareas

**Comprobado en código/repositorio:** existencia de los repositorios y ramas señaladas; rutas Push del Worker; validación de origen y tratamiento diferenciado de HTTP 403 externo; destino de `PUSH_WORKER_URL` en el PR; configuración versionada de KV y clave pública; estado Draft y abierto del PR #22; contratos de autenticación divergentes entre ramas.

**Pendiente de evidencia externa:** configuración real de Cloudflare por entorno; VAPID pública/privada efectivas; clave guardada en la suscripción Android; origen y cuerpo exactos de la respuesta HTTP 403; existencia de secretos CAP sin revelar valores; bindings KV efectivos; prueba de entrega Android.

**Bloqueos:** no hay acceso de solo lectura confirmado al estado efectivo de Cloudflare ni evidencia HTTP de la solicitud fallida. No realizar cambios sensibles para sortear estos bloqueos.

### Estado de control obligatorio

- Etapa actual: **1 — Consolidación del estado actual**, con diagnóstico focalizado en el 403.
- Etapas completadas: **ninguna certificada integralmente**; existen componentes de código implementados, pero ninguna etapa debe cerrarse sin evidencias de aceptación.
- Etapas en ejecución: **1, 2, 3 y 5**.
- Etapas pendientes de ejecución/cierre: **4 y 6**.
- Bloqueos: configuración efectiva de Cloudflare y captura/cuerpo de la respuesta 403.
- Próxima acción verificable: inspección de solo lectura del entorno Cloudflare para comparar `Origin` permitido, clave pública VAPID, presencia booleana de secretos y binding KV por Worker; después, correlacionar con el cuerpo HTTP de la prueba manual.

### Restricciones permanentes

No modificar `main`; no fusionar PR #22; no desplegar en Producción; no regenerar ni reemplazar VAPID; no renovar/eliminar suscripciones; no cambiar tokens o secretos; no exponer credenciales. Cualquier cambio sensible requiere presentar evidencia, propuesta, recursos afectados, riesgos y alternativas, y esperar autorización expresa.
