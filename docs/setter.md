# Setter de DMs (IA)

Una IA (Claude) sigue por DM las conversaciones que se le pasan y la deja a un humano cuando hace falta. Se le pasan de dos formas:

- **A mano:** quien lleva la cuenta abre la conversación con un mensaje fijo, por ejemplo a cada nuevo seguidor. Cuando la otra persona contesta, sigue la IA.
- **Desde una campaña:** una campaña con «Esperar respuesta» y «Pasar al setter cuando conteste» manda su pregunta de apertura, y cuando la persona contesta, sigue la IA en lugar del segundo mensaje fijo.

El repo no contiene nada de ninguna cuenta. El prompt, la frase de la plantilla, los enlaces, los nombres y los textos de los recordatorios van en variables de entorno, y cada cuenta puede tener las suyas.

## Cómo funciona

1. Llega un DM por el webhook de Zernio (`app/api/zernio/webhook/...`). Si la cuenta está en la lista del setter, `lib/setter/enqueue.ts` pone en cola un trabajo `setter-reply` que espera 60 s. Cada mensaje nuevo de la misma persona reinicia esa espera, así que a varias burbujas seguidas se contesta una sola vez.
2. El worker (`lib/setter/worker.ts`) carga la configuración de la cuenta, lee la conversación en Zernio y decide qué hacer (`lib/setter/decide.ts`):
   - Si la conversación todavía no es del setter, solo la coge cuando el último mensaje escrito a mano en la cuenta contiene la frase de la plantilla. Sin frase, nunca coge una a mano, y ni siquiera lee Zernio.
   - Si alguien escribe a mano desde la cuenta después de que el setter la coja, el setter se aparta para siempre (`OWNER_TOOK_OVER`).
   - Si la persona solo manda un audio o una foto, la conversación pasa a un humano.
   - Nunca contesta pasadas 23,5 h desde el último mensaje de la persona.
3. Claude (`lib/setter/brain.ts`) responde con el prompt de la cuenta y devuelve JSON: de 1 a 3 burbujas y una acción (`seguir`, `pasar_a_humano`, `no_contestar` o `cerrar`).
4. Con `seguir` se programa un único recordatorio (`setter-reminder`), entre 20 y 22 h después del último mensaje de la persona. Se cancela si contesta antes. El texto depende de si ya se le mandó alguno de los enlaces de la cuenta (`SETTER_CALENDAR_URL` o `SETTER_LINKS`).
5. La conversación queda en `HANDED_OFF` con `pasar_a_humano`, con `no_contestar`, si Claude falla o si Instagram no deja escribir. En todos esos casos llega un aviso (Telegram o WhatsApp) con el usuario, el motivo y un enlace `ig.me`. El aviso nunca incluye lo que escribió la persona.
6. Mientras el setter lleva una conversación, las campañas por palabra clave no responden en ella (`setterOwnsConversation`, en `processMessage`). En modo prueba sí responden, porque el setter no envía nada.

El estado de cada conversación se guarda en `SetterConversation`. Los borradores, las respuestas, los pases a un humano y los errores, en `SetterEvent`.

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

## Variables de entorno

Van en el worker. En la web (Vercel) solo hacen falta `SETTER_ENABLED` y `SETTER_ACCOUNT_USERNAMES`: el webhook pone el trabajo en cola y el worker comprueba el resto. Sin prompt, el setter no actúa en esa cuenta.

| Variable | Valor | Para qué |
|---|---|---|
| `SETTER_ENABLED` | `true` | Interruptor general |
| `SETTER_ACCOUNT_USERNAMES` | `usuario1,usuario2` | Cuentas en las que actúa |
| `SETTER_DRY_RUN` | `true` por defecto | Prepara los borradores y se los manda al revisor; no escribe a nadie |
| `SETTER_PROMPT` | texto | Prompt del setter. Alternativa: `SETTER_PROMPT_PATH`, la ruta de un archivo |
| `SETTER_TEMPLATE_PHRASE` | texto | Frase que identifica el mensaje escrito a mano (solo el modo a mano) |
| `SETTER_OWNER_NAME` / `SETTER_CONTACT_LABEL` | `la cuenta` / `Persona` | Nombres que aparecen en la transcripción |
| `SETTER_CALENDAR_URL` | URL | Sustituye a `[ENLACE_AGENDA]` en el prompt |
| `SETTER_LINKS` | `ENLACE_A=https://… ENLACE_B=https://…` | Más enlaces, separados por espacios o saltos de línea: `[ENLACE_A]` en el prompt pasa a ser su enlace. Sirve para tener una agenda por programa |
| `SETTER_REMINDER_AFTER_LINK` / `SETTER_REMINDER_NO_REPLY` | texto | El recordatorio, según se haya mandado el enlace o no |
| `ANTHROPIC_API_KEY` | (secreto) | Solo en el worker |
| `SETTER_MODEL` / `SETTER_EFFORT` | `claude-opus-5-5` / `medium` | Modelo y esfuerzo |
| `SETTER_DEBOUNCE_MS` | `60000` | Espera antes de contestar |
| `SETTER_REMINDER_MIN_HOURS` / `_MAX_HOURS` | `20` / `22` | Ventana del recordatorio |
| `SETTER_ALERT_PROVIDER` | `telegram`, `callmebot` o `log` | Con `log`, o si falta algún dato, los avisos solo quedan en `OperationalEvent` |
| `SETTER_TELEGRAM_BOT_TOKEN` | (secreto) | Bot de Telegram creado con @BotFather |
| `SETTER_ALERT_TELEGRAM_CHAT_ID` / `SETTER_DRYRUN_TELEGRAM_CHAT_ID` | id | Chat de quien lleva la cuenta y del revisor |
| `SETTER_ALERT_PHONE` / `SETTER_ALERT_CALLMEBOT_KEY` | (secreto) | WhatsApp por CallMeBot |
| `SETTER_DRYRUN_PHONE` / `SETTER_DRYRUN_CALLMEBOT_KEY` | (secreto) | WhatsApp del revisor por CallMeBot |

### Configuración por cuenta

Con varias cuentas en la misma instalación, cada una lleva sus variables con `__` y su usuario en mayúsculas («.» y otros símbolos pasan a «_»). Por ejemplo, para `mi.cuenta`: `SETTER_PROMPT__MI_CUENTA`, `SETTER_CALENDAR_URL__MI_CUENTA`, `SETTER_DRY_RUN__MI_CUENTA`…

- Una cuenta con alguna variable propia toma **solo de las suyas** el contenido: prompt, frase, nombres, enlaces, recordatorios, chats o teléfonos de aviso y modo prueba. Nunca hereda los de las variables generales, así que el prompt de una cuenta no puede acabar en otra.
- Su modo prueba está encendido mientras no ponga `SETTER_DRY_RUN__<CUENTA>=false`, aunque el general esté apagado.
- Modelo, esfuerzo, esperas, proveedor de avisos y token del bot salen de las suyas si las tiene y, si no, de las generales.
- `SETTER_ENABLED` y `SETTER_ACCOUNT_USERNAMES` son siempre generales: la cuenta tiene que estar en la lista.
- Una cuenta sin variables propias usa las generales, como antes.

## Scripts locales

- `npx tsx scripts/setter-simulate.ts --env <config.env> --escenarios <escenarios.json> [--cuenta <usuario>] [--salida <archivo.md>]`: pasa conversaciones inventadas por Claude y muestra qué respondería. No envía nada. La clave sale de `~/.secrets/anthropic.env`.
  - Con `--cuenta`, usa las variables de esa cuenta, como en producción. Una ruta de prompt relativa se busca junto al `.env` y después en la raíz del repo.
  - En `escenarios.json`, una entrada con una lista de turnos (`de`, `texto`, `hace_min`) da una sola respuesta, como en el modo a mano. Una entrada `{ "persona": [...] }` es una conversación completa desde una campaña: empieza con `_apertura` y el setter contesta de verdad a cada mensaje hasta que pasa la conversación, la cierra o se acaban los mensajes. `_palabra` es la palabra de la campaña.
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
- Que Zernio marca con `sentVia` los mensajes que manda una campaña. El modo prueba de campaña y la detección de lo escrito a mano cuentan con ello; la pregunta de apertura se reconoce además por el texto.
- Que Zernio puede escribir en conversaciones abiertas desde la app de Instagram. Si devuelve 409 `not_thread_owner`, hay que dar el control de las conversaciones a Zernio en Meta Business Suite.
