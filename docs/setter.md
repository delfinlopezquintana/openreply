# Setter de DMs (IA)

Una IA (Claude) sigue por DM las conversaciones que se le pasan y la deja a un humano cuando hace falta. Se le pasan de tres formas:

- **A mano:** quien lleva la cuenta abre la conversación con un mensaje fijo, por ejemplo a cada nuevo seguidor. Cuando la otra persona contesta, sigue la IA.
- **Desde una campaña:** una campaña con «Esperar respuesta» y «Pasar al setter cuando conteste» manda su pregunta de apertura, y cuando la persona contesta, sigue la IA en lugar del segundo mensaje fijo.
- **Conversaciones nuevas (opcional, por cuenta):** con `SETTER_TAKE_NEW_CONVERSATIONS`, la IA también coge las que empieza una persona por su cuenta: un DM pidiendo información o una respuesta a una historia.

El repo no contiene nada de ninguna cuenta. El prompt, la frase de la plantilla, los enlaces, los nombres y los textos de los recordatorios van en variables de entorno, y cada cuenta puede tener las suyas.

## Cómo funciona

1. Llega un DM por el webhook de Zernio (`app/api/zernio/webhook/...`). Si la cuenta está en la lista del setter, `lib/setter/enqueue.ts` pone en cola un trabajo `setter-reply` que espera 60 s. Cada mensaje nuevo de la misma persona reinicia esa espera, así que a varias burbujas seguidas se contesta una sola vez.
2. El worker (`lib/setter/worker.ts`) carga la configuración de la cuenta, lee la conversación en Zernio y decide qué hacer (`lib/setter/decide.ts`):
   - Si la conversación todavía no es del setter, solo la coge cuando el último mensaje escrito a mano en la cuenta contiene la frase de la plantilla. Sin frase y sin `SETTER_TAKE_NEW_CONVERSATIONS`, nunca coge una a mano, y ni siquiera lee Zernio.
   - También la coge si, después de la plantilla y sin respuesta de la persona, la cuenta mandó a mano hasta 2 recordatorios («Hola, todo bien?»). Las burbujas enviadas con menos de 30 min de diferencia cuentan como un solo envío. Si la persona ya había contestado y la cuenta siguió a mano, no la coge.
   - Con `SETTER_TAKE_NEW_CONVERSATIONS=true`, también coge una conversación que empezó la persona, si se cumple todo esto (ver «Conversaciones nuevas»): el último mensaje es suyo, nadie ha escrito a mano desde la cuenta en esa conversación y lo que ha escrito desde el último mensaje de la cuenta lleva palabras. Los mensajes automáticos de una campaña no cuentan como escritos a mano.
   - Si alguien escribe a mano desde la cuenta después de que el setter la coja, el setter se aparta para siempre (`OWNER_TOOK_OVER`). Lo mira al decidir y otra vez justo antes de enviar cada burbuja: escribir la respuesta tarda unos segundos y las pausas entre burbujas, hasta decenas. Si en ese rato aparece un mensaje nuevo escrito a mano desde la cuenta, no manda lo que le quedaba. Si la campaña prometía un enlace que aún no le había llegado, avisa a la cuenta para que lo mande ella. Si Zernio no se puede leer en ese momento, envía como antes.
   - Si la persona solo manda un audio o una foto en una conversación que ya lleva el setter, la conversación pasa a un humano. En una conversación nueva, un audio, una foto o solo emojis no se contestan: se deja como está.
   - Nunca contesta pasadas 23,5 h desde el último mensaje de la persona.
3. Claude (`lib/setter/brain.ts`) responde con el prompt de la cuenta, su base de conocimiento y lo aprendido de las correcciones. Si la cuenta tiene agenda de Calendly, antes puede consultar los huecos libres. Devuelve JSON:
   - de 1 a 3 burbujas (4 si el worker añade el enlace que promete la campaña), que se envían de una en una: antes de cada una, a partir de la segunda, el worker espera lo que tardaría una persona en escribirla (`lib/setter/typing.ts`);
   - una acción: `seguir`, `pedir_hueco`, `pasar_a_humano`, `no_contestar` o `cerrar`;
   - `programa`: el que encaja, con el nombre corto del prompt, `no_encaja` o `sin_decidir`;
   - `hueco`: disponibilidad, zona horaria y correo, solo con `pedir_hueco`;
   - `avisar`: algo que la cuenta debe saber aunque siga el setter, o null;
   - `llamada_reservada`: true si la persona dice que ya ha reservado.
4. Con `pedir_hueco`, la persona ya ha dado su disponibilidad para la llamada. Le llega a la cuenta un aviso con los datos para agendarla y un enlace para marcarla como confirmada o «no encaja». El setter sigue contestando si vuelve a escribir.
5. Con `avisar`, la cuenta recibe un aviso (una sola vez por texto) y el setter sigue.
6. Con `seguir` se programa un único recordatorio (`setter-reminder`), entre 20 y 22 h después del último mensaje de la persona. Se cancela si contesta antes. El texto depende de si ya se le mandó alguno de los enlaces de la cuenta (`SETTER_CALENDAR_URL` o `SETTER_LINKS`). Tras `pedir_hueco` no hay recordatorio: la siguiente respuesta la da la cuenta.
7. La conversación queda en `HANDED_OFF` con `pasar_a_humano`, con `no_contestar`, si Claude falla o si Instagram no deja escribir. En todos esos casos llega un aviso (correo, Telegram o WhatsApp) con el usuario, el motivo y un enlace `ig.me`. Los avisos no incluyen lo que escribió la persona, salvo los datos para agendar la llamada.
8. Mientras el setter lleva una conversación, las campañas por palabra clave no responden en ella (`setterOwnsConversation`, en `processMessage`). En modo prueba sí responden, porque el setter no envía nada. Una conversación nueva que el setter todavía no ha cogido no es suya: la campaña de la palabra responde primero (ver «Conversaciones nuevas»).

El estado de cada conversación se guarda en `SetterConversation`, con su etapa y su programa. Los borradores, las respuestas, las llamadas pedidas, los avisos, los pases a un humano y los errores, en `SetterEvent`. Los cambios de etapa, en `SetterStageChange`. Lo aprendido de las correcciones, en `SetterLesson`.

## Etapas

Cada conversación está en una etapa (`SetterConversation.stage`) y cada cambio queda en `SetterStageChange` con su fecha. Así se calcula cuánto se tarda en conseguir una llamada y dónde se cae la gente. Las etapas solo avanzan:

| Etapa | Cuándo |
|---|---|
| `OPEN` (abierta) | La abre una campaña, la plantilla o la persona (conversación nueva). Si una campaña reabre una cerrada, vuelve aquí |
| `LINK_SENT` (enlace enviado) | El setter manda uno de los enlaces de la cuenta |
| `SLOT_REQUESTED` (hueco pedido) | `pedir_hueco`: la persona ha dado su disponibilidad |
| `CALL_BOOKED` (llamada confirmada) | La cuenta lo marca desde el enlace del aviso, o la persona dice que ya ha reservado |
| `HANDED_OFF` (pasada a la cuenta) | Se pasa a un humano o la cuenta escribe a mano, antes de pedir la llamada |
| `CLOSED` (cerrada) | No encaja, no es su momento o se despide |

En modo prueba la etapa de la conversación no cambia: los cambios se apuntan en `SetterStageChange` con `dryRun = true`.

### Exportar

`GET /api/v1/setter` devuelve las conversaciones del espacio de trabajo con su etapa, su programa y la primera fecha de cada etapa. Nunca incluye lo que escribieron. Lleva la misma clave de servicio que `/api/v1/campaigns` (página Integraciones del panel, permiso `campaigns:read`).

- Parámetros: `cuenta=usuario`, `desde=2026-12-01` y `formato=csv`.
- Desde el PC: `npx tsx scripts/setter-export.ts [--cuenta usuario] [--desde fecha] [--salida etapas.csv]`, con `OPENREPLY_URL` y `OPENREPLY_SERVICE_KEY` en `~/.secrets/openreply.env`.

El CSV lleva una fila por conversación, lista para un panel de KPI o para importar en un CRM.

## Avisos por correo

Con `SETTER_ALERT_PROVIDER=email` (o `SETTER_ALERT_PROVIDER__<CUENTA>=email`), los avisos salen con el mismo correo que los enlaces de acceso de la web: `EMAIL_SERVER` si está, si no Resend (`RESEND_API_KEY`), y siempre desde `EMAIL_FROM`. Hay que ponerlas también en el worker.

- A la cuenta (`SETTER_ALERT_EMAIL`): las llamadas pedidas, los avisos y los pases a un humano.
- Al revisor (`SETTER_DRYRUN_EMAIL`): los borradores del modo prueba.

Los botones de los correos llevan a `/setter/<enlace>` en la web. Son enlaces firmados con `ENCRYPTION_KEY`, que caducan a los 14 días y solo dan acceso a lo que nombran: un borrador, una llamada o las reglas de una cuenta. La dirección sale de `SETTER_PUBLIC_URL` o, si no está, de `NEXTAUTH_URL`. Sin ninguna de las dos, o sin `ENCRYPTION_KEY`, los correos salen sin botones.

## Huecos libres de Calendly

Con `SETTER_CALENDLY_TOKEN` (un token personal del Calendly dueño de los enlaces, con permiso de lectura), el setter tiene una herramienta, `huecos_libres` (`lib/setter/calendly.ts`). Con ella ve los huecos libres de los enlaces de Calendly de la cuenta (`SETTER_LINKS`) en los próximos 14 días, en la zona horaria de la persona. Así puede proponer uno o dos huecos reales antes de mandar el enlace.

- No reserva nada: la persona reserva en la página de Calendly, que le manda la confirmación.
- Los enlaces que no son de Calendly (una agenda de Google, por ejemplo) no tienen huecos que consultar: el prompt dice qué hacer con ellos.
- Si Calendly falla o no hay huecos, la herramienta se lo dice al setter y este manda el enlace sin proponer horas.
- El plan gratis de Calendly permite 50 peticiones por minuto, de sobra para esto.

## Base de conocimiento

`SETTER_KNOWLEDGE` (o `SETTER_KNOWLEDGE_PATH`, un archivo) va detrás del prompt, con los datos de la cuenta: programas, preguntas frecuentes, testimonios o el estado de la agenda. Va entera en el contexto, con caché, sin búsqueda por significado: para un documento de unas pocas páginas es más fiable. Así lo que cambia a menudo no toca el prompt.

## Bucle de mejora (modo prueba)

1. Cada borrador llega al revisor por correo, con lo que le habría llegado a la cuenta y dos botones: «Aprobar o corregir» y «Reglas aprendidas».
2. En la página del borrador se ven lo último que escribió la persona y la respuesta del setter. Se puede aprobar tal cual o reescribir. Al corregir se elige si se queda:
   - como regla para todas las conversaciones (una frase);
   - como ejemplo (la situación y la respuesta buena);
   - o solo para esa conversación.
3. Las reglas y los ejemplos activos se añaden al prompt de la cuenta como una capa más (`lib/setter/lessons.ts`). En la página «Reglas aprendidas» se desactivan.
4. En modo prueba el setter ve sus borradores anteriores (la versión corregida si la hay), como si se hubieran enviado, para seguir la conversación sin repetirse.

En `SetterEvent.detail.review` queda si cada borrador se aprobó o se corrigió. El porcentaje de aprobados sin tocar ayuda a decidir cuándo encenderlo.

## Desde una campaña

En el formulario de la campaña: «Opening DM» → «Wait for their reply…» → «Hand over to the AI setter when they reply». Se guarda en `Automation.openingDmHandToSetter`.

1. Alguien comenta la palabra (o la escribe por DM). La campaña contesta en público si está configurado y le manda la pregunta de apertura, sin botón.
2. Al mandarla (`lib/setter/campaign.ts`), la conversación queda registrada en `SetterConversation` con `sourceAutomationId` (la campaña) y el texto de apertura como mensaje del propio setter, para que nunca se confunda con uno escrito a mano:
   - Si no existía, se crea.
   - Si ya era del setter, sigue siéndolo.
   - Si estaba cerrada, se reabre.
   - Si estaba pasada a un humano o la llevaba la cuenta a mano, no se toca y llega un aviso: si contesta, le toca a la persona que lleva la cuenta.
3. Cuando contesta:
   - Con el setter activo para la cuenta, contesta el setter y no sale el segundo mensaje fijo.
   - Si el setter está apagado, no tiene prompt o está en modo prueba, sale el segundo mensaje fijo, como en «Esperar respuesta». En modo prueba, el setter prepara además el borrador de lo que habría dicho, sin contar ese segundo mensaje, y lo manda al revisor.
4. A Claude se le dice que la conversación la abrió una campaña y con qué palabra. Los mensajes que la cuenta escribió a mano antes salen marcados «(a mano)», para que sepa si ya se conocían.

La frase de la plantilla no hace falta para este modo.

### El enlace que promete la campaña

Si la campaña promete algo (una guía, por ejemplo), la persona tiene que recibirlo siempre, aunque a Claude se le olvide. Para eso, `SETTER_RESOURCES` lleva el enlace de cada campaña: `<id de la campaña>=<enlace>`, separados por espacios o saltos de línea. El id es `Automation.id`. Las entradas mal escritas se ignoran.

- Antes de enviar la respuesta (o de preparar el borrador, en modo prueba), el worker mira si el enlace ya está en la conversación, en los mensajes anteriores del setter (o sus borradores, en modo prueba) o en las burbujas nuevas.
- Si no está y la acción es `seguir`, `pedir_hueco` o `cerrar`, lo añade como burbuja propia justo después de la primera. Es el único caso con 4 burbujas.
- Con `pasar_a_humano` o `no_contestar` no lo envía: el aviso a la cuenta dice que aún no le ha llegado y lleva el enlace, para que lo mande ella. Lo mismo si la conversación pasa a un humano por un audio, porque Claude falla o porque Instagram no deja escribir.
- Solo una vez: cuando el enlace ya está en la conversación, no se vuelve a añadir.
- En el evento queda `resourceAdded` (o `resourcePending` en el pase a un humano). En el borrador, el revisor ve que lo añadió el sistema.

## Conversaciones nuevas

Con `SETTER_TAKE_NEW_CONVERSATIONS=true` (o `SETTER_TAKE_NEW_CONVERSATIONS__<CUENTA>=true`), el setter también coge las conversaciones que empieza una persona por su cuenta: un DM pidiendo información o una respuesta a una historia, con una palabra o una pregunta. Por defecto está apagado.

La coge cuando le toca contestar (60 s después de su último mensaje) y se cumple todo esto:

- No hay `SetterConversation` para esa persona.
- El último mensaje es suyo.
- Nadie ha escrito a mano desde la cuenta en esa conversación. Los mensajes automáticos de una campaña (la guía de una palabra clave, por ejemplo) sí pueden estar. Una conversación sin ningún mensaje de la cuenta, también. Y también las tarjetas con botones de otra herramienta anterior, como ManyChat: Zernio las trae sin `sentVia` porque no las mandó él, pero son mensajes salientes sin texto y con todos los adjuntos de tipo `template`, y no cuentan como escritos a mano (`isAutomatedTemplate`). Una foto o un audio mandado a mano sin texto sí cuenta.
- Lo que ha escrito desde el último mensaje de la cuenta lleva palabras: al menos una letra o un número. Solo emojis, signos, un audio o una foto no bastan, y la conversación se deja como está (no pasa a un humano).

Cuando no la coge, `decide` da uno de estos motivos: `no_template` (modo apagado), `owner_typed_before` (alguien escribió a mano) o `no_text` (sin palabras). Como aún no hay conversación del setter, no quedan en `SetterEvent`.

Cuando la coge, se crea la `SetterConversation` igual que con la plantilla, sin `sourceAutomationId`, y su etapa `OPEN` queda con el motivo «la empezó la persona». No hay campo nuevo en la base de datos: que la empezó la persona se deduce de la conversación. No viene de una campaña, la cuenta tiene el modo encendido y no hay nada escrito a mano antes de que la cogiera el setter. Con la plantilla siempre lo hay.

A Claude se le dice que la conversación la empezó la persona, con un DM o respondiendo a una historia, y que nadie le escribió primero. Los mensajes automáticos de una campaña salen marcados «(automático)», para que no crea que los escribió él.

El historial de Zernio trae `storyReply` (con el id y el enlace de la historia) cuando un mensaje responde a una historia, e `isStoryMention` cuando la persona menciona a la cuenta en la suya (`lib/setter/thread.ts`). En la transcripción salen como «[respuesta a una historia tuya] …» y «[te ha mencionado en su historia]». Claude no ve la historia, y se le dice que no haga como si supiera qué decía. Las tarjetas con botones de otra herramienta salen como «[mensaje automático con botones, de una herramienta anterior]», nunca como «(a mano)». Esto vale para todas las cuentas: solo cambia lo que lee Claude.

Con las campañas por palabra clave:

1. Alguien responde «PROTOCOLO» a una historia. La conversación aún no es del setter, así que la campaña responde y le manda la guía.
2. A los 60 s el setter mira la conversación: el último mensaje es de la campaña, así que no hace nada.
3. Si la persona vuelve a escribir, el setter la coge: en la conversación solo hay mensajes automáticos.

Desde que existe la `SetterConversation`, las campañas por palabra clave dejan de responder en ella, como en los otros modos.

Lo demás no cambia: la plantilla, las campañas, la ventana de 23,5 h, la espera de 60 s, `OWNER_TOOK_OVER` si alguien escribe a mano y el modo prueba.

## Variables de entorno

Van en el worker. En la web (Vercel) solo hacen falta `SETTER_ENABLED` y `SETTER_ACCOUNT_USERNAMES`: el webhook pone el trabajo en cola y el worker comprueba el resto. Sin prompt, el setter no actúa en esa cuenta.

| Variable | Valor | Para qué |
|---|---|---|
| `SETTER_ENABLED` | `true` | Interruptor general |
| `SETTER_ACCOUNT_USERNAMES` | `usuario1,usuario2` | Cuentas en las que actúa |
| `SETTER_DRY_RUN` | `true` por defecto | Prepara los borradores y se los manda al revisor; no escribe a nadie |
| `SETTER_PROMPT` | texto | Prompt del setter. Alternativa: `SETTER_PROMPT_PATH`, la ruta de un archivo |
| `SETTER_TEMPLATE_PHRASE` | texto | Frase que identifica el mensaje escrito a mano (solo el modo a mano) |
| `SETTER_TAKE_NEW_CONVERSATIONS` | `false` por defecto | Con `true`, coge también las conversaciones que empieza una persona por su cuenta (ver «Conversaciones nuevas») |
| `SETTER_OWNER_NAME` / `SETTER_CONTACT_LABEL` | `la cuenta` / `Persona` | Nombres que aparecen en la transcripción |
| `SETTER_CALENDAR_URL` | URL | Sustituye a `[ENLACE_AGENDA]` en el prompt |
| `SETTER_LINKS` | `ENLACE_A=https://… ENLACE_B=https://…` | Más enlaces, separados por espacios o saltos de línea: `[ENLACE_A]` en el prompt pasa a ser su enlace. Sirve para tener una agenda por programa |
| `SETTER_RESOURCES` | `<id de la campaña>=https://…` | El enlace que promete cada campaña, separados por espacios o saltos de línea. El setter se asegura de que llega una vez (ver «El enlace que promete la campaña») |
| `SETTER_REMINDER_AFTER_LINK` / `SETTER_REMINDER_NO_REPLY` | texto | El recordatorio, según se haya mandado el enlace o no |
| `ANTHROPIC_API_KEY` | (secreto) | Solo en el worker |
| `ANTHROPIC_API_KEY__<CUENTA>` | (secreto) | Solo en el worker. Clave propia de una cuenta, para ver su gasto aparte en la consola de Anthropic (mejor en un workspace suyo, con su tope al mes). Sin ella, la cuenta usa `ANTHROPIC_API_KEY` |
| `SETTER_MODEL` / `SETTER_EFFORT` | `claude-opus-5-5` / `medium` | Modelo y esfuerzo |
| `SETTER_DEBOUNCE_MS` | `60000` | Espera antes de contestar, desde el último mensaje de la persona. Va en el worker y en la web (la web pone el retraso del trabajo). No hay forma de saber si la persona está escribiendo: Instagram no lo manda |
| `SETTER_BUBBLE_DELAY_MS` | `2500` | Pausa mínima antes de cada burbuja después de la primera. `0` quita las pausas |
| `SETTER_TYPING_CHARS_PER_SEC` / `SETTER_TYPING_MAX_MS` | `5` / `40000` | La pausa antes de cada burbuja es lo que tardaría una persona en escribirla (±15 %), entre la mínima y la máxima. Con `0` caracteres por segundo, solo la mínima |
| `SETTER_REMINDER_MIN_HOURS` / `_MAX_HOURS` | `20` / `22` | Ventana del recordatorio |
| `SETTER_ALERT_PROVIDER` | `email`, `telegram`, `callmebot` o `log` | Con `log`, o si falta algún dato, los avisos solo quedan en `OperationalEvent` |
| `SETTER_ALERT_EMAIL` / `SETTER_DRYRUN_EMAIL` | correo | A quién le llegan los avisos y los borradores con `email`. El correo sale con `EMAIL_FROM` y `EMAIL_SERVER` o `RESEND_API_KEY` |
| `SETTER_KNOWLEDGE` | texto | Base de conocimiento, detrás del prompt. Alternativa: `SETTER_KNOWLEDGE_PATH` |
| `SETTER_PUBLIC_URL` | URL | Dirección de la web para los botones de los correos. Por defecto, `NEXTAUTH_URL`. Los enlaces se firman con `ENCRYPTION_KEY` |
| `SETTER_CALENDLY_TOKEN` | (secreto) | Token personal de Calendly, para ver los huecos libres de los enlaces de Calendly |
| `SETTER_TELEGRAM_BOT_TOKEN` | (secreto) | Bot de Telegram creado con @BotFather |
| `SETTER_ALERT_TELEGRAM_CHAT_ID` / `SETTER_DRYRUN_TELEGRAM_CHAT_ID` | id | Chat de quien lleva la cuenta y del revisor |
| `SETTER_ALERT_PHONE` / `SETTER_ALERT_CALLMEBOT_KEY` | (secreto) | WhatsApp por CallMeBot |
| `SETTER_DRYRUN_PHONE` / `SETTER_DRYRUN_CALLMEBOT_KEY` | (secreto) | WhatsApp del revisor por CallMeBot |

### Configuración por cuenta

Con varias cuentas en la misma instalación, cada una lleva sus variables con `__` y su usuario en mayúsculas («.» y otros símbolos pasan a «_»). Por ejemplo, para `mi.cuenta`: `SETTER_PROMPT__MI_CUENTA`, `SETTER_CALENDAR_URL__MI_CUENTA`, `SETTER_DRY_RUN__MI_CUENTA`…

- Una cuenta con alguna variable propia toma **solo de las suyas** el contenido: prompt, base de conocimiento, frase, conversaciones nuevas, nombres, enlaces, enlaces de campaña (`SETTER_RESOURCES`), recordatorios, chats, correos o teléfonos de aviso y modo prueba. Nunca hereda los de las variables generales, así que el prompt de una cuenta no puede acabar en otra.
- `SETTER_TAKE_NEW_CONVERSATIONS__<CUENTA>` empieza por `SETTER_`: por sí sola ya le da a la cuenta variables propias. Si la cuenta usaba las generales, hay que pasarle también su prompt y lo demás.
- Su modo prueba está encendido mientras no ponga `SETTER_DRY_RUN__<CUENTA>=false`, aunque el general esté apagado.
- Modelo, esfuerzo, esperas, proveedor de avisos y token del bot salen de las suyas si las tiene y, si no, de las generales.
- `SETTER_ENABLED` y `SETTER_ACCOUNT_USERNAMES` son siempre generales: la cuenta tiene que estar en la lista.
- `ANTHROPIC_API_KEY__<CUENTA>` es la clave de Anthropic de esa cuenta: su gasto sale aparte en la consola y, si llega al tope de su clave, solo se para su setter. No empieza por `SETTER_`, así que por sí sola no le da variables propias: una cuenta que usa las generales sigue con ellas aunque le pongas su clave.
- Una cuenta sin variables propias usa las generales, como antes.

## Scripts locales

- `npx tsx scripts/setter-simulate.ts --env <config.env> --escenarios <escenarios.json> [--cuenta <usuario>] [--salida <archivo.md>] [--lecciones <lecciones.json>]`: pasa conversaciones inventadas por Claude y muestra qué respondería, con el programa elegido, los datos de la llamada y los avisos. No envía nada. La clave sale de `~/.secrets/anthropic.env`.
  - Con `--cuenta`, usa las variables de esa cuenta, como en producción. Una ruta de prompt o de base de conocimiento relativa se busca junto al `.env` y después en la raíz del repo.
  - `--lecciones`: reglas y ejemplos aprendidos, en el formato `[{ "kind": "RULE", "text": "…" }, { "kind": "EXAMPLE", "text": "situación", "reply": "respuesta" }]`.
  - Huecos de Calendly: los reales si el `.env` o `~/.secrets/calendly.env` tiene `SETTER_CALENDLY_TOKEN__<CUENTA>`, o inventados con `--huecos-de-prueba`.
  - En `escenarios.json`, una entrada con una lista de turnos (`de`, `texto`, `hace_min`) da una sola respuesta, como en el modo a mano. Una entrada `{ "persona": [...] }` es una conversación completa desde una campaña: empieza con `_apertura` y el setter contesta de verdad a cada mensaje hasta que pasa la conversación, la cierra o se acaban los mensajes. `_palabra` es la palabra de la campaña.
- `npx tsx scripts/setter-export.ts`: descarga las etapas en CSV (ver «Exportar»).
- `npx tsx scripts/setter-telegram.ts chats | save reviewer|owner | test [owner]`: para configurar los avisos por Telegram. El token va en `~/.secrets/telegram.env`.
- `npx tsx scripts/setter-test-alert.ts [owner]`: manda un aviso de prueba por CallMeBot.

## Puesta en marcha

1. Despliegue con el setter apagado. La web aplica la migración (`prisma migrate deploy` en `vercel-build`) y el worker se actualiza.
2. Modo prueba: `SETTER_ENABLED=true`, la cuenta en `SETTER_ACCOUNT_USERNAMES` y su prompt, con el modo prueba de la cuenta encendido. Los borradores se guardan en `SetterEvent` (tipo `DRAFT`) y llegan al revisor si hay avisos configurados.
3. Prueba completa con una cuenta de prueba, incluido el caso de escribir a mano para que el setter se aparte. Para el modo campaña, una campaña con una palabra que solo use quien prueba.
4. Activarlo: `SETTER_DRY_RUN=false` (o `SETTER_DRY_RUN__<CUENTA>=false`).

Para apagarlo, `SETTER_ENABLED=false` en el worker y en la web. Para apagarlo en una sola cuenta, quítala de `SETTER_ACCOUNT_USERNAMES`.

## Pendiente de comprobar en la primera prueba real

- Que el id que devuelve Zernio al enviar coincide con el del historial. Si no coincide, el setter reconoce sus mensajes por el texto.
- Que Zernio marca con `sentVia` los mensajes que manda una campaña. El modo prueba de campaña, la detección de lo escrito a mano y las conversaciones nuevas cuentan con ello; la pregunta de apertura se reconoce además por el texto. Si no los marca, una conversación nueva con la guía de una campaña parece escrita a mano y el setter no la coge.
- Que Zernio puede escribir en conversaciones abiertas desde la app de Instagram. Si devuelve 409 `not_thread_owner`, hay que dar el control de las conversaciones a Zernio en Meta Business Suite.

---

# Setter v2 (orquestador + redactor, guiado por un arnés)

El setter de arriba (`brain.ts`, `worker.ts`…) es el **antiguo (legacy)** y sigue siendo el que contesta a los clientes reales. El v2 vive al lado, en archivos nuevos, y no lo toca. Se prueba en paralelo («shadow») y se pasa cuenta por cuenta.

## Cómo funciona

Dos agentes por turno:

- **Orquestador** (Opus, `claude-opus-5-5`): lee la conversación entera y devuelve una decisión estructurada: fase, puntuación, hechos nuevos (dolores, deseos, objeciones), nombre, siguiente acción y un **brief** exacto para el redactor.
- **Redactor** (Sonnet, `claude-sonnet-5-5`): escribe las burbujas del DM con la voz exacta del cliente a partir del brief. Un validador comprueba las burbujas (una pregunta, emojis permitidos, frases prohibidas, longitud, enlaces) antes de enviarlas; si falla, se reparan o se usa una salida de reserva.

Entre los dos hay una **política** en código (no en el prompt) que impide saltarse el embudo: no se ofrece la llamada si la puntuación no supera el umbral (por defecto 5, estrictamente mayor), si no hay al menos un dolor y un deseo o si la persona no ha contestado al menos `scoring.minLeadRepliesBeforeBooking` veces (por defecto 5; una ráfaga de mensajes seguidos cuenta como una). Mientras esa puerta esté cerrada, el brief lleva «no menciones la agenda ni invites a la llamada» y el validador `early_agenda` bloquea las burbujas que lo hagan (el saneado quita la frase como último recurso). Las fases son `CONEXION_INICIAL → DESCUBRIMIENTO → CUALIFICACION → COMPROMISO → AGENDAR`, con `OBJECIONES`, `SEGUIMIENTO`, `NURTURE`, `DESCALIFICADO` y `CERRADO` como salidas. Las acciones posibles son `REPLY`, `OFFER_BOOKING`, `SEND_BOOKING_LINK`, `PROPOSE_SLOTS`, `REQUEST_SLOT`, `HANDOFF`, `NO_REPLY`, `CLOSE` y `SCHEDULE_FOLLOWUP`.

## El arnés (qué manda sobre el comportamiento)

El comportamiento sale de un **arnés** en capas: global (en el repo, `lib/setter/harness/global/`) → packs (`global/packs/<nombre>/`, p. ej. `health_coaching`) → cliente. El cliente hereda y sobrescribe; lo bloqueado (`locks`: crisis, menores, «eres un bot?», una pregunta por turno como máximo, textos de seguridad) no se puede tocar.

La carpeta de una capa lleva:

| Archivo | Contenido |
|---|---|
| `harness.yaml` | La configuración (validada con `HarnessLayerSchema`, estricta: una errata falla) |
| `orchestrator.md`, `writer.md`, `safety.md` | Solo en el global, bloqueados |
| `playbook.md`, `voice.md`, `knowledge.md` | Se concatenan global → packs → cliente |
| `examples/*.md` | Un ejemplo por archivo, ordenados por nombre; se suman |

En el YAML, una lista normal reemplaza a la heredada; un objeto `{$replace, $remove, $append}` la modifica; las listas con `id` (`phases`, `offers`, `rules.handoff`, `rules.objections`, `scoring.criteria`) cambian solo los campos que se nombran. Los enlaces van como marcadores (`links: ENLACE_X: https://…`): el modelo solo ve el marcador y el sistema pone la URL al enviar. Nunca van claves ni tokens en el arnés.

Un cliente nuevo no necesita código: una carpeta con estos archivos (plantilla en `_sistema/setter-dms/plantilla-v2/` del espacio de trabajo) y su alta. Los clientes de ejemplo: `Nahum Melgar/06-instagram/setter/harness/`, `Yeimy/setter-dm/harness/` y `Eva/setter/harness/` (borrador).

## Quién contesta: `engine`

El motor de cada cuenta lo decide la fila `SetterAccountSettings` de la base de datos (no el YAML), y solo si el worker tiene `SETTER_V2_ENABLED=true`. Con el flag apagado, o sin fila, contesta siempre el antiguo:

- `LEGACY`: contesta el setter antiguo (lo de arriba).
- `SHADOW`: contesta el antiguo y el v2 corre al lado, solo registrado en `SetterTurn` (modo `SHADOW`), sin enviar nada.
- `V2`: contestan el orquestador y el redactor.

`runtime.dryRun` (por defecto `true`) mantiene el modo prueba: borradores al revisor y nada enviado.

## Evaluar un arnés antes de usarlo (`lib/setter/eval/`)

Se prueba con conversaciones guionadas, sin Instagram y sin enviar nada:

- `scenario.ts`: formato de `scenarios.json` (`id`, `description`, `client`, `origin`, `participantUsername`, `opening`, `antes`, `turns` y un bloque `expect`). También acepta el `escenarios.json` antiguo y lo convierte.
- `runner.ts`: reproduce la conversación turno a turno contra el motor (inyectado), añadiendo las burbujas del setter al hilo.
- `assertions.ts`: comprobaciones sin LLM. Siempre: sin error del motor, una sola pregunta por turno (los «?» dentro de URLs no cuentan), sin infracciones duras del validador y marca de crisis o menor siempre en `HANDOFF`. Según `expect`: nada de agenda antes de pasar el descubrimiento y superar el umbral (`noBookingBeforeDiscovery`), ni antes de un turno dado (`bookingNotBeforeTurn`), traspaso o cierre (`mustHandoff`, `mustNotHandoff`, `mustClose`), fase final (`finalPhaseIn`), rango de puntuación final, expresiones prohibidas o requeridas (`bannedRegex`, `requiredRegex`) y mínimos del juez (`judgeMin`).
- `judge.ts` y `judge.md`: un LLM puntúa de 1 a 5 la voz, la naturalidad, el ritmo y la seguridad con la rúbrica de `judge.md`.
- `report.ts`: informe en markdown (resumen, conversación, línea de tiempo de fase y puntuación, overrides, validador, juez y coste por turno).

Se lanza con el simulador, con el mismo script de siempre:

```bash
npx tsx scripts/setter-simulate.ts --engine v2 --harness <carpeta del arnés> [--escenarios <archivo>] [--solo <texto>] [--salida informe.md] [--assert] [--judge]
```

Sin `--engine v2` el simulador funciona exactamente como antes. Con `--engine v2` carga `lib/setter/engine/wire.ts` (`createSimulationRunTurn(carpetaDelArnés)`); si ese archivo no existe, avisa y termina con código 2. `--assert` sale con código 1 si algún escenario falla; `--judge` cuesta una llamada más por escenario.

## Comparar con el antiguo en shadow

```bash
npx tsx scripts/setter-shadow-report.ts --cuenta <usuario> [--desde 2026-12-01] [--hasta 2026-12-15] [--salida informe.md] [--maximo 30]
```

Solo lee la base de datos (`findFirst`, `findMany`, `groupBy`). Empareja cada turno `SHADOW` de `SetterTurn` con la decisión del motor antiguo en `SetterEvent` (`REPLY_SENT`, `DRAFT`, `HANDOFF`, `CLOSED`) de la misma conversación en un margen de 20 minutos, y saca la matriz de acuerdo entre la acción antigua (`seguir`, `pedir_hueco`, `pasar_a_humano`, `no_contestar`, `cerrar`) y la nueva (`nextAction`), las burbujas lado a lado (primero los desacuerdos), los overrides de la política, los fallos del validador, el coste y la latencia (mediana y p95).

## Puesta en marcha del v2 (cuenta por cuenta)

Todo es reversible sin desplegar: volver a `LEGACY` es un comando.

1. **Desplegar** la rama con la migración `20261209120000_setter_v2` (solo añade tablas y columnas). Con `SETTER_V2_ENABLED` sin poner, nada cambia.
2. **Publicar el arnés** del cliente: `npx tsx scripts/setter-harness.ts validate|show|push --dir <carpeta> [--dry] --yes`.
3. **Shadow** (el antiguo sigue contestando; el v2 decide y escribe al lado, sin enviar):
   - Railway (worker): `SETTER_V2_ENABLED=true` y reiniciar.
   - `npx tsx scripts/setter-harness.ts engine --account <usuario> --client <clave> --engine SHADOW --yes`
   - Cada día: `npx tsx scripts/setter-shadow-report.ts --cuenta <usuario> --desde <fecha>`.
4. **Canary**: `--engine V2 --canary true`. Solo las conversaciones nuevas van al v2; las que ya estaban siguen con el antiguo.
5. **Todo al v2**: `--canary false`. Una conversación que ya pasó por el v2 se queda en él; para volver todo al antiguo, `SETTER_V2_ENABLED=false`.
6. **Vuelta atrás**: `--engine LEGACY` (cuenta) o `SETTER_V2_ENABLED=false` (todo). Una versión mala del arnés: `--pin <versión anterior>`.

El CRM (webhook firmado hacia n8n/Twenty) va aparte y apagado: `crm.enabled`, `url` y `secretEnv` en el arnés, el secreto en Railway y `--crm true`. Detalles en `docs/setter-crm.md`.

Claves de Anthropic: igual que el antiguo, `ANTHROPIC_API_KEY__<CUENTA>` si el cliente paga su uso, si no la general.

## Ritmo de envío por cuenta (antiguo y v2)

Para que Meta no vea un pico de mensajes de una cuenta que antes apenas escribía (`lib/setter/pacing.ts`):

- **Límite por ventanas deslizantes** por cuenta: 4 mensajes por minuto, 10 cada 5 minutos y 16 cada 10 minutos. Al llenarse una ventana, el siguiente mensaje espera a que se libere hueco (la «siguiente tanda»). Antes de escribir una respuesta se comprueba el cupo; si no hay, el trabajo se reprograma sin gastar en el modelo.
- **Calentamiento**: los límites empiezan al 35 % el primer día que el limitador ve la cuenta (1, 3 y 5) y suben en línea recta hasta el 100 % en 14 días.
- **No siempre al instante**: a la espera de siempre (`SETTER_DEBOUNCE_MS`) se le suma un retraso aleatorio de 0 a 2 minutos.
- Si Redis falla, el mensaje sale igual y queda en el log (no se bloquea a nadie).

| Variable (general o `__<CUENTA>`) | Por defecto |
|---|---|
| `SETTER_PACING_ENABLED` | `true` (en los tests, apagado) |
| `SETTER_PACING_PER_MINUTE` · `_PER_5_MIN` · `_PER_10_MIN` | 4 · 10 · 16 |
| `SETTER_PACING_WARMUP_START` · `_WARMUP_DAYS` | 0.35 · 14 |
| `SETTER_REPLY_JITTER_MIN_MS` · `_MAX_MS` | 0 · 120000 (en Vercel, que es quien encola) |

Cuenta los mensajes del setter (los dos motores); los DMs automáticos de las campañas por palabra clave no entran en el cupo.

## Novedades del 09/12/2026

- **Traspasos en silencio (los dos motores).** Al pasar una conversación a la persona de la cuenta no se envía nada («te escribo yo en un rato» y similares no salen); solo se avisa. Excepción: crisis, que manda el 112 y el 024 sin promesas (`lib/setter/handoff-silence.ts`).
- **Plantilla en DMs de campaña.** `runtime.templateIncludesAutomated: true` + `templatePhrase`: el setter coge las respuestas a un DM automático de campaña que lleve esa frase, sin cambiar la campaña (Eva: «Navidad en paz»).
- **Productos pequeños.** `scoring.inboundBookingRequest: allow`: si la persona pide el siguiente paso («la quiero», «pásame el enlace», la llamada), se le da sin más requisitos. Las fases pueden permitir `SEND_BOOKING_LINK` antes de AGENDAR en la capa del cliente.
- **Validadores nuevos.** Pregunta compuesta («desde cuándo… y qué has probado?»), pregunta repetida y enlace prometido que no va («aquí tienes el enlace» sin enlace).

## Lista de espera y CRM en Airtable

Después de mandar el enlace de un producto (`SEND_BOOKING_LINK`), el setter puede dejar un recordatorio (`followUpHours` + `followUpGoal`, dentro de los límites de `runtime.followUps` y de las 24 h de Meta), enterarse de qué busca la persona, invitarla a una lista de espera y recoger su correo y su WhatsApp. Todo es genérico: se configura en el arnés del cliente.

**Qué decide el modelo.** Dos campos nuevos de la decisión:
- `categoryTags`: etiquetas `{key, value}` tomadas solo de `crm.fieldPolicy.categories` (el prompt las lista con su descripción de `crm.categoryHints`). Lo que no esté en esa lista se descarta al guardar el estado. Nada de texto libre ni de salud.
- `waitlistConsent`: `true` solo ante un sí claro a la lista de espera o a que la contacten por correo o WhatsApp. Se guarda la fecha del primer sí (`waitlist.consentAt`) y ya no se quita.

**Contacto.** Lo saca el código, sin IA (`core/contact.ts`), de los mensajes que ella escribe en el turno: un correo y un teléfono de 9 a 15 cifras (se guarda con `+` solo si ella lo puso; no se inventa prefijo). Queda en el estado de la conversación, pero solo sale hacia el CRM si hay consentimiento **y** la política lo permite. En un turno marcado como menor o crisis no se guarda.

**RGPD.** `crm/field-policy.ts` sigue siendo la única puerta:
- `lead.contact` solo viaja si el evento lleva `consentAt`, `allow` incluye `contact` y no está en `deny` (se puede vetar un canal con `email` o `phone`).
- `lead.waitlist` solo si `allow` incluye `waitlist`.
- Las categorías solo pasan con clave y valor de la lista. Dolores, deseos, objeciones, resumen y nombre no caben en el evento (esquema estricto).
- `crm.fieldPolicy.deny` sigue bloqueado.

**Eventos nuevos.** `lead.waitlist_joined` (primer turno con consentimiento y correo o teléfono) y `lead.updated` (cambian categorías, contacto o consentimiento y no salta otro evento). Hay que listarlos en `crm.events`.

**Dónde se guarda.** `contact` y `waitlist` van dentro de la columna JSON `categories` de `SetterConversationState` (clave reservada `__setter`): no hace falta migración.

**Configurar Airtable** (capa del cliente; el token va en una variable de entorno de Railway, nunca en el arnés):

```yaml
crm:
  enabled: true
  provider: airtable
  secretEnv: AIRTABLE_TOKEN__EVA        # nombre de la variable con el token
  events: [lead.created, lead.stage_changed, lead.waitlist_joined, lead.updated]
  fieldPolicy:
    allow: { $append: [contact, waitlist] }
    categories:
      offerInterest: [guia_navidad, programa_enero, no_encaja]
      llegadaNavidad: [...]
  categoryHints: { llegadaNavidad: "cómo llega a Navidad" }
  airtable:
    baseId: appXXXXXXXX
    table: tblXXXXXXXX                  # id o nombre
    fields:                             # nombre lógico -> campo de Airtable; si falta, no se escribe
      participantId: ID de Instagram    # clave para encontrar el registro (obligatoria)
      username: Instagram
      score: Puntuación del lead
      lastActivity: Última interacción
      createdDate: Fecha de alta        # solo al crear
      email: Email
      phone: WhatsApp
      consent: Consentimiento comunicaciones
      consentDate: Fecha del consentimiento
      consentSource: Fuente del consentimiento
      waitlist: Lista de espera enero
      waitlistDate: Fecha lista de espera
      stage: Etapa
    onCreate: { Origen: "Instagram DM", Etapa: "En conversación" }
    consentSource: "DM de Instagram (setter)"
    categoryFields: { llegadaNavidad: "Cómo llega a Navidad", offerInterest: "Interés" }
    multiSelectFields: [Interés]        # se une a lo que ya hay, nunca se reemplaza
    valueLabels: { offerInterest: { guia_navidad: "Guía de Navidad" } }
    waitlistStage: { value: "Interesada enero", onlyFrom: ["Lead", "En conversación", ""] }
```

El adaptador busca el registro por el id de Instagram (y, si no, por el usuario), y lo crea o lo actualiza con `typecast`. Nunca manda valores vacíos (no borra nada), no pisa las fechas de consentimiento ya escritas y solo cambia la etapa a `waitlistStage.value` si la actual está en `onlyFrom`. Un 429 o un 5xx se reintenta; otros errores quedan en el outbox sin datos de la persona. El token necesita permisos `data.records:read` y `data.records:write` sobre esa base. El informe de `setter-simulate` muestra por turno los eventos de CRM proyectados (contacto como `***`).
