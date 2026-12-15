/**
 * Aviso antes de cada llamada: un email al dueño de la cuenta una hora antes, con el
 * resumen de la conversación, los puntos clave con sus palabras, lo que contó de salud
 * y el enlace a su ficha del CRM. Lo envía el worker; esto lo activa y lo prueba.
 * Lee la base de datos (DATABASE_URL), así que se lanza con Railway:
 *
 *   npx tsx scripts/setter-precall.ts activar --cuenta nahummelgar --email correo@gmail.com [--zona Asia/Makassar]
 *   npx tsx scripts/setter-precall.ts desactivar --cuenta nahummelgar
 *   npx tsx scripts/setter-precall.ts probar --cuenta nahummelgar --para otro@correo.com [--reserva <id>] [--sin-setter]
 *
 * --zona   zona horaria de la hora del email, la de donde está el dueño (Bali: Asia/Makassar);
 *          sin ella, la del arnés.
 * probar   manda a --para el email de una llamada (por defecto, la próxima del setter; con
 *          --sin-setter, la próxima que no viene del setter) sin marcarla como avisada.
 */
function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
}
const has = (name: string) => process.argv.includes(`--${name}`);

async function main() {
  const { prisma } = await import("../lib/db/client");
  const command = process.argv[2];
  const name = arg("cuenta")?.replace(/^@/, "");
  if (!name) throw new Error("Falta --cuenta");
  const account = await prisma.instagramAccount.findFirstOrThrow({ where: { username: { equals: name, mode: "insensitive" } } });

  if (command === "activar" || command === "desactivar") {
    const email = command === "activar" ? arg("email")?.trim() : null;
    if (command === "activar" && !email?.includes("@")) throw new Error("Falta --email");
    const zona = arg("zona")?.trim();
    if (zona) new Intl.DateTimeFormat("es-ES", { timeZone: zona }); // throws on an unknown zone
    await prisma.setterAccountSettings.update({
      where: { instagramAccountId: account.id },
      data: { preCallEmail: email, ...(zona ? { preCallTimeZone: zona } : {}) },
    });
    console.log(command === "activar" ? `Aviso antes de cada llamada ACTIVADO para @${name}.` : `Aviso DESACTIVADO para @${name}.`);
  } else if (command === "probar") {
    const to = arg("para")?.trim();
    if (!to?.includes("@")) throw new Error("Falta --para");
    const id =
      arg("reserva") ??
      (
        await prisma.setterBooking.findFirst({
          where: {
            instagramAccountId: account.id,
            status: "SCHEDULED",
            excluded: false,
            conversationId: has("sin-setter") ? null : { not: null },
          },
          orderBy: { startAt: "desc" },
          select: { id: true },
        })
      )?.id;
    if (!id) throw new Error("No hay ninguna llamada para probar");
    const { buildPreCallMail } = await import("../lib/setter/bookings/precall-run");
    const { sendSetterMail } = await import("../lib/setter/mail");
    const mail = await buildPreCallMail(id);
    await sendSetterMail({ to, subject: `[PRUEBA] ${mail.subject}`, text: mail.text, html: mail.html });
    console.log(`Prueba enviada (reserva ${id}, ${mail.fromSetter ? "del setter" : "sin setter"}${mail.briefFailed ? ", SIN resumen" : ""}).`);
  } else {
    throw new Error("Comando: activar | desactivar | probar");
  }
  await prisma.$disconnect();
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
