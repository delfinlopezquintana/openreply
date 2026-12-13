/**
 * Llamadas del setter: el informe para facturar y los ajustes a mano.
 * Lee la base de datos (DATABASE_URL), así que se lanza con Railway:
 *
 *   npx tsx scripts/setter-bookings.ts calendario --cuenta nahummelgar --id correo@gmail.com[,otro@group.calendar.google.com]
 *   npx tsx scripts/setter-bookings.ts sincronizar --cuenta nahummelgar
 *   npx tsx scripts/setter-bookings.ts informe --cuenta nahummelgar --mes 2026-12 [--csv salida.csv]
 *   npx tsx scripts/setter-bookings.ts asignar --reserva <id> --usuario <instagram>
 *   npx tsx scripts/setter-bookings.ts asignar --reserva <id> --ninguna [--nota "sesión de clienta"]
 *
 * calendario   guarda el calendario de Google que se lee (compartido con la cuenta de servicio).
 * sincronizar  lee el calendario ahora, sin esperar al worker (necesita GOOGLE_SERVICE_ACCOUNT_JSON).
 * informe      cada llamada del mes con su estado y si cuenta para la factura (SI, REVISAR, NO).
 * asignar      fija a mano de qué conversación salió una llamada, o que no es del setter.
 */
import { writeFileSync } from "node:fs";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
}
const has = (name: string) => process.argv.includes(`--${name}`);

const METHOD: Record<string, string> = {
  UTM: "enlace del setter",
  EMAIL: "correo dado en el DM",
  USERNAME: "@usuario en el evento",
  TIMING: "reservó tras el enlace",
  NAME: "solo por el nombre",
  MANUAL: "a mano",
};

async function main() {
  const { prisma } = await import("../lib/db/client");
  const { billingVerdict } = await import("../lib/setter/bookings/match");
  const command = process.argv[2];

  const accountByName = async (name: string | undefined) => {
    if (!name) throw new Error("Falta --cuenta");
    return prisma.instagramAccount.findFirstOrThrow({ where: { username: { equals: name.replace(/^@/, ""), mode: "insensitive" } } });
  };

  if (command === "calendario") {
    const account = await accountByName(arg("cuenta"));
    const id = arg("id")?.trim();
    if (!id) throw new Error("Falta --id (el correo del calendario)");
    const n = await prisma.setterAccountSettings.updateMany({ where: { instagramAccountId: account.id }, data: { bookingCalendarId: id } });
    if (!n.count) throw new Error("La cuenta no tiene ajustes del setter v2");
    console.log(`Calendario de @${account.username}: ${id}`);
  } else if (command === "sincronizar") {
    const account = await accountByName(arg("cuenta"));
    const { serviceAccountFromEnv } = await import("../lib/setter/bookings/google-calendar");
    const { syncAccountBookings } = await import("../lib/setter/bookings/sync");
    const key = serviceAccountFromEnv();
    if (!key) throw new Error("Falta GOOGLE_SERVICE_ACCOUNT_JSON");
    const settings = await prisma.setterAccountSettings.findUniqueOrThrow({ where: { instagramAccountId: account.id } });
    if (!settings.bookingCalendarId) throw new Error("Primero: calendario --cuenta … --id …");
    console.log(await syncAccountBookings({ instagramAccountId: account.id, bookingCalendarId: settings.bookingCalendarId }, key));
  } else if (command === "informe") {
    const account = await accountByName(arg("cuenta"));
    const month = arg("mes") ?? new Date().toISOString().slice(0, 7);
    const from = new Date(`${month}-01T00:00:00Z`);
    const to = new Date(from);
    to.setUTCMonth(to.getUTCMonth() + 1);
    const bookings = await prisma.setterBooking.findMany({ where: { instagramAccountId: account.id, startAt: { gte: from, lt: to } }, orderBy: { startAt: "asc" } });
    const convs = await prisma.setterConversation.findMany({
      where: { id: { in: bookings.map((b) => b.conversationId).filter((x): x is string => Boolean(x)) } },
      select: { id: true, participantUsername: true, createdAt: true },
    });
    const conv = new Map(convs.map((c) => [c.id, c]));
    const fmt = new Intl.DateTimeFormat("es-ES", { timeZone: "Europe/Madrid", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
    const rows = bookings.map((b) => {
      const c = b.conversationId ? conv.get(b.conversationId) : undefined;
      const estado = b.status === "CANCELED" ? "cancelada" : b.noShow ? "no se presentó" : b.startAt > new Date() ? "pendiente" : "pasada";
      return {
        reserva: b.id,
        llamada: fmt.format(b.startAt),
        estado,
        instagram: c?.participantUsername ? `@${c.participantUsername}` : "",
        atribucion: b.matchMethod ? METHOD[b.matchMethod] ?? b.matchMethod : "sin atribuir",
        cuenta: billingVerdict(b),
        evento: b.excluded ? `(excluida${b.note ? `: ${b.note}` : ""})` : (b.title ?? ""),
      };
    });
    console.log(`\nLlamadas de @${account.username} en ${month} (hora de España)\n`);
    for (const r of rows) console.log(`${r.cuenta.padEnd(7)} ${r.llamada}  ${r.estado.padEnd(14)} ${r.instagram.padEnd(28)} ${r.atribucion.padEnd(22)} ${r.evento.slice(0, 50)}  [${r.reserva}]`);
    const count = (v: string) => rows.filter((r) => r.cuenta === v).length;
    console.log(`\nCuentan: ${count("SI")}   Por revisar: ${count("REVISAR")}   No cuentan: ${count("NO")}`);
    const out = arg("csv");
    if (out) {
      const esc = (v: string) => (/[",\n;]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
      const head = ["reserva", "llamada", "estado", "instagram", "atribucion", "cuenta", "evento"] as const;
      writeFileSync(out, [head.join(","), ...rows.map((r) => head.map((h) => esc(r[h])).join(","))].join("\n") + "\n", "utf8");
      console.log(`CSV guardado en ${out}`);
    }
  } else if (command === "asignar") {
    const id = arg("reserva");
    if (!id) throw new Error("Falta --reserva");
    const booking = await prisma.setterBooking.findUniqueOrThrow({ where: { id } });
    if (has("ninguna")) {
      await prisma.setterBooking.update({ where: { id }, data: { excluded: true, conversationId: null, matchMethod: "MANUAL", note: arg("nota") ?? null } });
      console.log("Marcada como llamada que no es del setter.");
    } else {
      const username = arg("usuario")?.replace(/^@/, "");
      if (!username) throw new Error("Falta --usuario o --ninguna");
      const c = await prisma.setterConversation.findFirstOrThrow({
        where: { instagramAccountId: booking.instagramAccountId, participantUsername: { equals: username, mode: "insensitive" } },
      });
      await prisma.setterBooking.update({ where: { id }, data: { excluded: false, conversationId: c.id, matchMethod: "MANUAL", note: arg("nota") ?? null } });
      if (booking.status !== "CANCELED") {
        const { moveStage } = await import("../lib/setter/stages");
        await moveStage({ record: { id: c.id, instagramAccountId: c.instagramAccountId, stage: c.stage }, to: "CALL_BOOKED", reason: "reserva asignada a mano" });
      }
      console.log(`Asignada a @${c.participantUsername}.`);
    }
  } else {
    console.log("Comandos: calendario, sincronizar, informe, asignar (detalles al principio del archivo).");
  }
  await prisma.$disconnect();
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
