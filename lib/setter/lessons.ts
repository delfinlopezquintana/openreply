import { prisma } from "@/lib/db/client";

/** A rule or worked example the reviewer taught the setter from a corrected draft. */
export interface SetterLessonText {
  kind: string;
  text: string;
  reply?: string | null;
}

const CACHE_MS = 60_000;
const cache = new Map<string, { at: number; lessons: SetterLessonText[] }>();

/** Active lessons of an account, oldest first, cached for a minute. Never throws. */
export async function loadLessons(instagramAccountId: string): Promise<SetterLessonText[]> {
  const hit = cache.get(instagramAccountId);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.lessons;
  try {
    const rows = await prisma.setterLesson.findMany({
      where: { instagramAccountId, active: true },
      orderBy: { createdAt: "asc" },
      select: { kind: true, text: true, reply: true },
      take: 200,
    });
    cache.set(instagramAccountId, { at: Date.now(), lessons: rows });
    return rows;
  } catch (error) {
    console.error("[Setter] could not load lessons:", error instanceof Error ? error.message : error);
    return hit?.lessons ?? [];
  }
}

export function forgetLessons(instagramAccountId?: string) {
  if (instagramAccountId) cache.delete(instagramAccountId);
  else cache.clear();
}

/** The prompt layer with what was learned from corrections; empty when there is nothing. */
export function lessonsBlock(lessons: SetterLessonText[]): string {
  const rules = lessons.filter((l) => l.kind === "RULE").map((l) => `- ${l.text.trim()}`);
  const examples = lessons
    .filter((l) => l.kind === "EXAMPLE" && l.reply?.trim())
    .map((l, i) => `Ejemplo ${i + 1}. Situación: ${l.text.trim()}\nRespuesta buena:\n${l.reply!.trim()}`);
  if (!rules.length && !examples.length) return "";
  return [
    "## Correcciones aprendidas",
    "",
    "Salen de borradores tuyos que la persona que lleva la cuenta corrigió. Mandan sobre lo anterior si chocan, salvo las reglas de seguridad y el formato de respuesta.",
    ...(rules.length ? ["", "Reglas:", ...rules] : []),
    ...(examples.length ? ["", "Ejemplos (imita el tono y la forma, no copies los datos):", "", examples.join("\n\n")] : []),
  ].join("\n");
}
