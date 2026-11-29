# Setter de DMs (IA)

Sigue por DM las conversaciones que la persona que lleva la cuenta abre a mano con un mensaje fijo, por ejemplo a cada nuevo seguidor. Cuando la otra persona contesta, una IA (Claude) continúa la conversación con el prompt de la cuenta, y la pasa a un humano cuando hace falta.

El repo no contiene nada de ninguna cuenta. El prompt, la frase de la plantilla, los enlaces, los nombres y los textos de los recordatorios van en variables de entorno.

## Cómo funciona

1. Llega un DM por el webhook de Zernio (`app/api/zernio/webhook/...`). `lib/setter/enqueue.ts` pone en cola un trabajo `setter-reply` que espera 60 s. Cada mensaje nuevo de la misma persona reinicia esa espera, así que a varias burbujas seguidas se contesta una sola vez.
2. El worker (`lib/setter/worker.ts`) lee la conversación en Zernio y decide qué hacer (`lib/setter/decide.ts`):
   - Si la conversación todavía no es del setter, solo la coge cuando el último mensaje escrito a mano en la cuenta contiene `SETTER_TEMPLATE_PHRASE`.
   - Si alguien escribe a mano desde la cuenta después de eso, el setter se aparta para siempre (`OWNER_TOOK_OVER`).
   - Si la persona solo manda un audio o una foto, la conversación pasa a un humano.
   - Nunca contesta pasadas 23,5 h desde el último mensaje de la persona.
3. Claude (`lib/setter/brain.ts`) responde con el prompt de la cuenta y devuelve JSON: de 1 a 3 burbujas y una acción (`seguir`, `pasar_a_humano`, `no_contestar` o `cerrar`).
4. Con `seguir` se programa un único recordatorio (`setter-reminder`), entre 20 y 22 h después del último mensaje de la persona. Se cancela si contesta antes.
5. La conversación queda en `HANDED_OFF` con `pasar_a_humano`, con `no_contestar`, si Claude falla o si Instagram no deja escribir. En todos esos casos llega un aviso (Telegram o WhatsApp) con el usuario, el motivo y un enlace `ig.me`. El aviso nunca incluye lo que escribió la persona.
6. Mientras el setter lleva una conversación, las campañas por palabra clave no responden en ella (`setterOwnsConversation`, en `processMessage`). En modo prueba sí responden, porque el setter no envía nada.

El estado de cada conversación se guarda en `SetterConversation`. Los borradores, las respuestas, los pases a un humano y los errores, en `SetterEvent`.

## Variables de entorno

Van en el worker. `SETTER_ENABLED`, `SETTER_ACCOUNT_USERNAMES`, `SETTER_TEMPLATE_PHRASE` y `SETTER_PROMPT` también van en la web, porque el webhook decide allí si pone el trabajo en cola. Sin prompt o sin frase de plantilla, el setter no actúa.

| Variable | Valor | Para qué |
|---|---|---|
| `SETTER_ENABLED` | `true` | Interruptor general |
| `SETTER_ACCOUNT_USERNAMES` | `usuario1,usuario2` | Cuentas en las que actúa |
| `SETTER_DRY_RUN` | `true` por defecto | Prepara los borradores y se los manda al revisor; no escribe a nadie |
| `SETTER_PROMPT` | texto | Prompt del setter. Alternativa: `SETTER_PROMPT_PATH`, la ruta de un archivo |
| `SETTER_TEMPLATE_PHRASE` | texto | Frase que identifica el mensaje escrito a mano |
| `SETTER_OWNER_NAME` / `SETTER_CONTACT_LABEL` | `la cuenta` / `Persona` | Nombres que aparecen en la transcripción |
| `SETTER_CALENDAR_URL` | URL | Sustituye a `[ENLACE_AGENDA]` en el prompt |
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

## Scripts locales

- `npx tsx scripts/setter-simulate.ts --env <config.env> --escenarios <escenarios.json>`: pasa conversaciones inventadas por Claude y muestra qué respondería. No envía nada. La clave sale de `~/.secrets/anthropic.env`.
- `npx tsx scripts/setter-telegram.ts chats | save reviewer|owner | test [owner]`: para configurar los avisos por Telegram. El token va en `~/.secrets/telegram.env`.
- `npx tsx scripts/setter-test-alert.ts [owner]`: manda un aviso de prueba por CallMeBot.

## Puesta en marcha

1. Despliegue con el setter apagado. La web aplica la migración (`prisma migrate deploy` en `vercel-build`) y el worker se actualiza.
2. Modo prueba: `SETTER_ENABLED=true` y `SETTER_DRY_RUN=true`, con el prompt y la frase puestos. Los borradores se guardan en `SetterEvent` (tipo `DRAFT`) y llegan al revisor si hay avisos configurados.
3. Prueba completa con una cuenta de prueba, incluido el caso de escribir a mano para que el setter se aparte.
4. Activarlo: `SETTER_DRY_RUN=false`.

Para apagarlo, `SETTER_ENABLED=false` en el worker y en la web.

## Pendiente de comprobar en la primera prueba real

- Que el id que devuelve Zernio al enviar coincide con el del historial. Si no coincide, el setter reconoce sus mensajes por el texto.
- Que Zernio puede escribir en conversaciones abiertas desde la app de Instagram. Si devuelve 409 `not_thread_owner`, hay que dar el control de las conversaciones a Zernio en Meta Business Suite.
