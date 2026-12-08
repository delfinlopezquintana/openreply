# Setter v2 → CRM

Cómo sale del setter la información del embudo hacia el CRM (Twenty, vía n8n) y, sobre todo, qué **no** sale nunca.

Flujo: `turno del setter → diffCrmEvents → projectEvent (política de campos) → bandeja SetterCrmOutbox → job setter-crm → webhook firmado → n8n → Twenty`.

**Está apagado por defecto.** Un cliente solo exporta si en su `harness.yaml` pone `crm.enabled: true` y hay URL y secreto. Sin eso, el setter funciona igual y no sale nada.

## 1. Qué se envía y qué no

Cada evento lleva solo esto:

| Campo | Qué es | Siempre |
|---|---|---|
| `id` | UUID del evento (sirve para deduplicar) | sí |
| `type` | `lead.created`, `lead.phase_changed`, `lead.score_changed`, `lead.stage_changed` | sí |
| `occurredAt` | fecha ISO del turno | sí |
| `client`, `account` | clave del cliente y su usuario de Instagram | sí |
| `lead.participantId` | id de Instagram de la persona | sí (clave para no duplicar) |
| `lead.username` | su @usuario | sí (a menos que `deny` lo incluya) |
| `lead.stage` | etapa del embudo (`OPEN`, `LINK_SENT`, `SLOT_REQUESTED`, `CALL_BOOKED`, `HANDED_OFF`, `CLOSED`) | solo si `allow` incluye `stage` |
| `lead.phase` | fase de la conversación (`DESCUBRIMIENTO`, `AGENDAR`…) | solo si `allow` incluye `phase` |
| `lead.score` | puntuación 0-10 | solo si `allow` incluye `score` |
| `lead.categories` | etiquetas cerradas (p. ej. `offerInterest: "integra"`) | solo las que estén en `fieldPolicy.categories` y con un valor de su lista |
| `previous` | stage, phase y score de antes (con las mismas reglas) | según `allow` |

**Nunca sale**, pase lo que pase con la política:

- Dolores, deseos y objeciones de la persona.
- El resumen de la conversación.
- Marcas de seguridad (`sensitiveFlags`: crisis, menor, medicación, embarazo…).
- Su nombre, el texto de los mensajes, el motivo del encaje o del descarte.
- Cualquier dato de salud.

### Por qué (RGPD)

Los mensajes de un lead de un coach de nutrición o de bienestar pueden contener datos de salud, que son categoría especial (art. 9 RGPD): síntomas, medicación, trastornos alimentarios, embarazo. Tratarlos exige base jurídica reforzada, y meterlos en un CRM los esparce por más sistemas, más usuarios y más copias de seguridad. La regla del proyecto es que **el CRM guarda contacto, etapa, origen e importes, y nada más**. Para que no dependa de que nadie se acuerde, está garantizado de tres formas:

1. **Por construcción.** `CrmEventSchema` es estricto (`.strict()`): el evento no tiene sitio para texto libre. Los textos del estado de la conversación ni siquiera se leen al calcular los eventos.
2. **Lista de permitidos.** `projectEvent` construye un evento nuevo copiando solo lo que `fieldPolicy.allow` autoriza. Las categorías solo pasan si la clave está en `fieldPolicy.categories` **y** el valor está en su lista: si el orquestador etiqueta algo raro (`salud: "SIBO"`), se descarta.
3. **Lista de denegados.** Lo que esté en `fieldPolicy.deny` no pasa aunque esté en `allow`. Y `deny` está bloqueado en el arnés global (`locks: crm.fieldPolicy.deny`): un cliente no puede quitarlo.

Hay un test de propiedades (`__tests__/setter-v2-crm-policy.test.ts`) que genera cientos de estados con frases de salud reconocibles («SIBO», «reflujo», «medicación»…) y comprueba que ninguna aparece en lo que sale.

El `@usuario` y el `participantId` sí viajan: son datos personales (contacto), pero son lo mínimo para tener una persona por lead en el CRM. Eso exige el contrato de encargado del tratamiento con cada cliente (art. 28) antes de activar su exportación.

## 2. Cuándo se genera cada evento

| Evento | Se emite cuando |
|---|---|
| `lead.created` | No había estado previo (o tenía 0 turnos). Es el **único** evento de ese turno: ya lleva la foto completa del lead. |
| `lead.phase_changed` | La fase cambia. |
| `lead.score_changed` | La nota pasa a otro número entero (5,9 → 6,0 sí; 6,1 → 6,2 no), cruza el umbral de agendar (`bookingThreshold`; «por encima» es estrictamente mayor), o pasa de/a «sin nota». Así no hay un evento por cada decimal. |
| `lead.stage_changed` | Cambia la etapa del embudo (la que ya usan las páginas de admin). |

Si el cliente no tiene el tipo en `crm.events`, o el campo que cambia no está en `allow` (p. ej. `lead.score_changed` sin `score` permitido), el evento no se envía: no llevaría nada útil.

`categories.offerInterest` se rellena con lo que etiquete el orquestador; si no etiquetó nada, se deduce de la oferta decidida: su id si encaja, `no_encaja` si no. Solo sale si el cliente lo permite.

## 3. Ejemplos de payload

Con la política de ejemplo (`allow: [stage, phase, score, offerInterest]`, `offerInterest: [integra, activa, no_encaja]`).

`lead.created`:

```json
{
  "id": "6b0f6c0e-6f0b-4a53-9a38-1d2f6f7c2b11",
  "type": "lead.created",
  "occurredAt": "2026-12-08T10:00:00.000Z",
  "client": "nahum",
  "account": "nahum.melgar",
  "lead": {
    "participantId": "17841400000000001",
    "username": "marta_lopez",
    "stage": "OPEN",
    "phase": "CONEXION_INICIAL",
    "score": null,
    "categories": {}
  },
  "previous": {}
}
```

`lead.phase_changed`:

```json
{
  "id": "0a7d6a52-2c1e-4a4f-8b53-7c7c0f4d9a02",
  "type": "lead.phase_changed",
  "occurredAt": "2026-12-08T10:42:10.000Z",
  "client": "nahum",
  "account": "nahum.melgar",
  "lead": { "participantId": "17841400000000001", "username": "marta_lopez", "stage": "OPEN", "phase": "CUALIFICACION", "score": 4.5, "categories": { "offerInterest": "integra" } },
  "previous": { "stage": "OPEN", "phase": "DESCUBRIMIENTO", "score": 3.2 }
}
```

`lead.score_changed`:

```json
{
  "id": "3d9e5b8a-1f40-4d6e-9c0a-5b1b8f6d7e03",
  "type": "lead.score_changed",
  "occurredAt": "2026-12-08T11:05:00.000Z",
  "client": "nahum",
  "account": "nahum.melgar",
  "lead": { "participantId": "17841400000000001", "username": "marta_lopez", "stage": "OPEN", "phase": "COMPROMISO", "score": 7.1, "categories": { "offerInterest": "integra" } },
  "previous": { "stage": "OPEN", "phase": "COMPROMISO", "score": 4.8 }
}
```

`lead.stage_changed`:

```json
{
  "id": "c1f2a7d4-8b3e-4e19-a6d5-2e9f0b7c4a04",
  "type": "lead.stage_changed",
  "occurredAt": "2026-12-08T11:20:00.000Z",
  "client": "nahum",
  "account": "nahum.melgar",
  "lead": { "participantId": "17841400000000001", "username": "marta_lopez", "stage": "CALL_BOOKED", "phase": "AGENDAR", "score": 7.1, "categories": { "offerInterest": "integra" } },
  "previous": { "stage": "LINK_SENT", "phase": "AGENDAR", "score": 7.1 }
}
```

Con una política más restrictiva (`allow: [phase]`) desaparecen `stage`, `score` y `offerInterest` del evento. Los campos ausentes no se envían como `null`: no existen.

## 4. Firma y verificación

Cada petición es un `POST` con el JSON en el cuerpo y estas cabeceras:

| Cabecera | Valor |
|---|---|
| `X-Setter-Signature` | `t=<timestamp>,v1=<hex>` |
| `X-Setter-Event` | el tipo de evento |
| `X-Setter-Delivery` | el `id` del evento (igual en los reintentos: úsalo para deduplicar) |

La firma es `HMAC-SHA256(secreto, "<timestamp>.<cuerpo>")` en hexadecimal; el `timestamp` va en segundos Unix. Hay que verificar sobre el **cuerpo en crudo** y rechazar timestamps de hace más de 300 s (evita reenvíos). No se siguen redirecciones, el tiempo máximo es de 10 s y solo se envía a `https` (o `http` en localhost, para pruebas).

### Nodo Code de n8n (JavaScript)

En el nodo **Webhook**, activa *Options → Raw Body*, y en el servidor de n8n permite el módulo (`NODE_FUNCTION_ALLOW_BUILTIN=crypto`). Pon el secreto en una variable de entorno de n8n (`SETTER_CRM_SECRET`), no en el flujo. Según mis datos de la versión actual de n8n, el cuerpo en crudo llega como binario en base64; si tu versión lo entrega distinto, ajusta esa línea.

```javascript
const crypto = require('crypto');

const item = $input.first();
const header = item.json.headers['x-setter-signature'] || '';
const rawBody = Buffer.from(item.binary.data.data, 'base64').toString('utf8');

const parts = Object.fromEntries(header.split(',').map((p) => p.trim().split('=')));
const ts = Number(parts.t);
const given = parts.v1 || '';

const expected = crypto
  .createHmac('sha256', $env.SETTER_CRM_SECRET)
  .update(`${ts}.${rawBody}`)
  .digest('hex');

const fresh = Number.isFinite(ts) && Math.abs(Date.now() / 1000 - ts) <= 300;
const sameLength = given.length === expected.length;
const valid =
  fresh &&
  sameLength &&
  crypto.timingSafeEqual(Buffer.from(given, 'hex'), Buffer.from(expected, 'hex'));

if (!valid) {
  throw new Error('Firma del setter no válida'); // el flujo se corta aquí; responde 401 con un nodo de error
}

return [{ json: JSON.parse(rawBody) }];
```

Un nodo posterior (IF) puede deduplicar por `$json.id`. Si respondes con un 2xx, el setter da el evento por entregado; con otro código, reintenta.

## 5. Propuesta de mapeo a Twenty

Una **Person** por lead. Clave de deduplicación: `participantId` + `account` (la misma persona puede escribir a dos cuentas). Si el workspace de Twenty es por cliente, basta `participantId` y el `username` como etiqueta.

| Evento | Campo del evento | Campo de Person en Twenty |
|---|---|---|
| todos | `lead.participantId` + `account` | `instagramId` (único, texto) |
| todos | `lead.username` | `instagram` (enlace o texto) y nombre provisional = `@usuario` |
| `lead.stage_changed`, `created` | `lead.stage` | `etapa` (selección): Lead / Conversación / Llamada agendada / Venta, según la tabla de abajo |
| `lead.phase_changed`, `created` | `lead.phase` | `faseSetter` (selección) |
| `lead.score_changed`, `created` | `lead.score` | `puntuacion` (número) |
| cualquiera | `lead.categories.offerInterest` | `ofertaInteres` (selección: integra / activa / no_encaja) |
| `lead.created` | `account` | `origen` = `Instagram DM`, y `cuenta` = `account` |
| todos | `occurredAt` | fecha de la etapa correspondiente (`fechaLead`, `fechaLlamadaAgendada`…); solo se escribe la primera vez |

Etapas de OpenReply a etapas del embudo común (Visita → Lead → Conversación → Llamada agendada → Venta):

| `lead.stage` | Etapa en Twenty |
|---|---|
| `OPEN` | Conversación |
| `LINK_SENT`, `SLOT_REQUESTED` | Conversación (con el enlace enviado) |
| `CALL_BOOKED` | Llamada agendada |
| `HANDED_OFF`, `CLOSED` | sin cambio de etapa; lo decide quien cierre la venta |

«Venta» no la marca el setter: llega de Stripe o Whop por su propio flujo. Los eventos se aplican como upsert (buscar por `instagramId`, crear si no existe, actualizar si existe); como pueden llegar repetidos o desordenados, usa el `occurredAt` para no pisar un dato más nuevo con uno más viejo. Los nombres de los campos son una propuesta: se crean al montar el espacio del cliente (ver `_sistema/kpi/PLAN.md`).

## 6. Activarlo para un cliente

En el `harness.yaml` del cliente (capa cliente; hereda del global):

```yaml
crm:
  enabled: true
  url: https://n8n.tu-dominio.com/webhook/setter-nahum
  secretEnv: SETTER_CRM_SECRET_NAHUM      # NOMBRE de la variable, nunca el secreto
  events: [lead.created, lead.phase_changed, lead.score_changed, lead.stage_changed]
  fieldPolicy:
    allow: [stage, phase, score, offerInterest]
    categories:
      offerInterest: [integra, activa, no_encaja]
    # deny viene del arnés global y está bloqueado: no se toca
```

Pasos:

1. Genera un secreto largo y aleatorio (32 bytes o más).
2. Guárdalo **solo** en las variables de entorno de Railway (o del servidor donde corra el worker) con el nombre de `secretEnv`, y como variable de entorno de n8n para verificar. No lo pongas en el `harness.yaml`, ni en el chat, ni en el repo.
3. Publica el arnés del cliente y activa `crmEnabled` en los ajustes de su cuenta.
4. Prueba con una conversación de prueba y revisa en n8n que llega, que la firma valida y que el payload no trae nada de más.

Si falta la URL, falta la variable o la cuenta no tiene `crmEnabled`, la fila de la bandeja queda en `DISABLED` y no se envía nada. Para reintentar tras arreglarlo, se pone la fila en `PENDING`.

## 7. Entrega y reintentos

- Los eventos se guardan en la bandeja (`SetterCrmOutbox`) dentro de la transacción del turno y se envían después, desde el job `setter-crm`. Un fallo del CRM nunca afecta a la conversación.
- Si el destino responde con error o no responde, el job falla y BullMQ lo reintenta con su espera. A los 8 intentos (configurable) la fila pasa a `FAILED`.
- La clave de deduplicación de la bandeja (`conversationId:tipo:triggerMessageId`) evita encolar dos veces el mismo evento si se repite un turno.

## 8. Código

| Archivo | Para qué |
|---|---|
| `lib/setter/crm/events.ts` | `diffCrmEvents`, `toOutboxItems` |
| `lib/setter/crm/field-policy.ts` | `projectEvent`, `projectEvents`, `assertNoSensitiveData` |
| `lib/setter/crm/sign.ts` | `signPayload`, `signatureHeader`, `verifySignature` |
| `lib/setter/crm/processor.ts` | `processCrmOutbox` (cuerpo del job) |
| `lib/setter/adapters/crm-webhook.ts` | `createCrmWebhook` (envío real) |
| `lib/setter/adapters/crm-noop.ts` | `createCrmNoop` (no envía nada) |
