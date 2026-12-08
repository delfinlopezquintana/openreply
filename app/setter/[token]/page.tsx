import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import {
  approveDraft,
  correctDraft,
  loadSetterPage,
  setLessonActive,
  settleCall,
  type CallView,
  type DraftView,
  type LessonsView,
} from "@/lib/setter/review";

/**
 * Page behind the AI setter's email links: review a dry-run draft, settle a
 * requested call, or switch learned rules on and off. Reached only with a
 * signed, expiring link; every action checks the link again.
 */

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Setter - OpenReply",
  robots: { index: false, follow: false },
};

type PageProps = {
  params: Promise<{ token: string }>;
  searchParams: Promise<{ hecho?: string }>;
};

const DONE: Record<string, string> = {
  aprobado: "Borrador aprobado.",
  corregido: "Corrección guardada. El setter la tendrá en cuenta a partir de ahora.",
  vacio: "Escribe al menos un mensaje para guardar la corrección.",
  confirmada: "Llamada marcada como confirmada.",
  descartada: "Marcada como «no encaja». El setter ya no seguirá esa conversación.",
  regla: "Hecho.",
  error: "Este enlace ya no vale. Usa el del último correo.",
};

const box = "border border-white/10 bg-white/[0.035] p-6";
const button = "inline-flex items-center justify-center border border-white/20 bg-white px-4 py-2 text-sm font-semibold text-black hover:bg-zinc-200";
const ghost = "inline-flex items-center justify-center border border-white/20 px-4 py-2 text-sm font-semibold text-white hover:bg-white/10";
const label = "text-xs font-semibold uppercase tracking-wide text-cyan-100";
const field = "mt-2 w-full border border-white/15 bg-black/40 p-3 text-sm text-white";

function Bubbles({ items }: { items: string[] }) {
  return (
    <div className="mt-3 space-y-2">
      {items.map((text, i) => (
        <p key={i} className="whitespace-pre-wrap bg-white/10 px-3 py-2 text-sm text-white">
          {text}
        </p>
      ))}
    </div>
  );
}

function Review({ view, token }: { view: DraftView; token: string }) {
  async function approve() {
    "use server";
    const ok = await approveDraft(token);
    redirect(`/setter/${token}?hecho=${ok ? "aprobado" : "error"}`);
  }
  async function correct(formData: FormData) {
    "use server";
    const result = await correctDraft(token, {
      mensajes: String(formData.get("mensajes") ?? ""),
      guardar: String(formData.get("guardar") ?? "nada"),
      regla: String(formData.get("regla") ?? ""),
      situacion: String(formData.get("situacion") ?? ""),
    });
    redirect(`/setter/${token}?hecho=${result === "ok" ? "corregido" : result === "empty" ? "vacio" : "error"}`);
  }
  const shown = view.review?.status === "corrected" && view.review.mensajes?.length ? view.review.mensajes : view.mensajes;
  return (
    <>
      <section className={box}>
        <p className={label}>Borrador del setter · modo prueba</p>
        <h1 className="mt-3 text-2xl font-black text-white">{view.username ? `@${view.username}` : "Conversación"}</h1>
        <p className="mt-2 text-sm text-zinc-400">
          {view.fase} · {view.accion}
          {view.programa ? ` · ${view.programa}` : ""} · {view.motivo}
        </p>
        {view.contexto.length > 0 && (
          <>
            <p className={`${label} mt-6`}>Lo último que escribió</p>
            <div className="mt-3 space-y-2">
              {view.contexto.map((text, i) => (
                <p key={i} className="whitespace-pre-wrap border-l-2 border-white/20 pl-3 text-sm text-zinc-300">
                  {text}
                </p>
              ))}
            </div>
          </>
        )}
        <p className={`${label} mt-6`}>{view.review?.status === "corrected" ? "Tu corrección" : "Lo que contestaría"}</p>
        <Bubbles items={shown} />
        {view.review?.status === "approved" && <p className="mt-4 text-sm text-emerald-300">Ya lo aprobaste.</p>}
        <form action={approve} className="mt-6">
          <button type="submit" className={button}>
            Aprobar tal cual
          </button>
        </form>
      </section>

      <section className={`${box} mt-6`}>
        <p className={label}>Corregir</p>
        <form action={correct} className="mt-4 space-y-5">
          <label className="block text-sm text-zinc-300">
            Cómo debería haber contestado (deja una línea en blanco entre mensajes; como mucho tres, o cuatro con el enlace de la campaña)
            <textarea name="mensajes" rows={6} defaultValue={shown.join("\n\n")} className={field} required />
          </label>
          <fieldset className="space-y-2 text-sm text-zinc-300">
            <legend className="mb-2">¿Qué aprende de esto?</legend>
            <label className="flex items-center gap-2">
              <input type="radio" name="guardar" value="regla" /> Una regla para todas las conversaciones
            </label>
            <label className="flex items-center gap-2">
              <input type="radio" name="guardar" value="ejemplo" /> Un ejemplo (esta situación y tu respuesta)
            </label>
            <label className="flex items-center gap-2">
              <input type="radio" name="guardar" value="nada" defaultChecked /> Nada: solo corregir esta conversación
            </label>
          </fieldset>
          <label className="block text-sm text-zinc-300">
            La regla, en una frase (si eliges regla)
            <input name="regla" className={field} placeholder="Ej.: no preguntes dos veces lo mismo" />
          </label>
          <label className="block text-sm text-zinc-300">
            La situación, sin nombres ni datos de salud concretos (si eliges ejemplo)
            <input name="situacion" className={field} defaultValue={view.contexto.join(" / ")} />
          </label>
          <button type="submit" className={button}>
            Guardar corrección
          </button>
        </form>
      </section>
    </>
  );
}

function Call({ view, token }: { view: CallView; token: string }) {
  async function booked() {
    "use server";
    const ok = await settleCall(token, "booked");
    redirect(`/setter/${token}?hecho=${ok ? "confirmada" : "error"}`);
  }
  async function notAFit() {
    "use server";
    const ok = await settleCall(token, "not_a_fit");
    redirect(`/setter/${token}?hecho=${ok ? "descartada" : "error"}`);
  }
  return (
    <section className={box}>
      <p className={label}>Llamada pedida por el setter</p>
      <h1 className="mt-3 text-2xl font-black text-white">{view.username ? `@${view.username}` : "Conversación"}</h1>
      <dl className="mt-4 space-y-1 text-sm text-zinc-300">
        {view.program && <div>Programa: {view.program}</div>}
        <div>Disponibilidad: {view.slot?.disponibilidad || "no la ha dicho"}</div>
        <div>Zona horaria: {view.slot?.zona_horaria || "no la ha dicho"}</div>
        <div>Correo: {view.slot?.correo || "no lo ha dado"}</div>
        <div>Etapa: {view.stageLabel}</div>
      </dl>
      <div className="mt-6 flex flex-wrap gap-3">
        <form action={booked}>
          <button type="submit" className={button}>
            Llamada confirmada
          </button>
        </form>
        <form action={notAFit}>
          <button type="submit" className={ghost}>
            No encaja
          </button>
        </form>
      </div>
    </section>
  );
}

function Lessons({ view, token }: { view: LessonsView; token: string }) {
  async function toggle(formData: FormData) {
    "use server";
    const ok = await setLessonActive(token, String(formData.get("id") ?? ""), formData.get("activa") === "1");
    redirect(`/setter/${token}?hecho=${ok ? "regla" : "error"}`);
  }
  return (
    <section className={box}>
      <p className={label}>Lo que ha aprendido el setter</p>
      <h1 className="mt-3 text-2xl font-black text-white">{view.username ? `@${view.username}` : "Cuenta"}</h1>
      {view.lessons.length === 0 && <p className="mt-4 text-sm text-zinc-400">Todavía no hay reglas ni ejemplos.</p>}
      <ul className="mt-4 space-y-4">
        {view.lessons.map((lesson) => (
          <li key={lesson.id} className={`border border-white/10 p-4 ${lesson.active ? "" : "opacity-50"}`}>
            <p className={label}>{lesson.kind === "RULE" ? "Regla" : "Ejemplo"}</p>
            <p className="mt-2 whitespace-pre-wrap text-sm text-white">{lesson.text}</p>
            {lesson.reply && <p className="mt-2 whitespace-pre-wrap border-l-2 border-white/20 pl-3 text-sm text-zinc-300">{lesson.reply}</p>}
            <form action={toggle} className="mt-3">
              <input type="hidden" name="id" value={lesson.id} />
              <input type="hidden" name="activa" value={lesson.active ? "0" : "1"} />
              <button type="submit" className={ghost}>
                {lesson.active ? "Desactivar" : "Activar"}
              </button>
            </form>
          </li>
        ))}
      </ul>
    </section>
  );
}

export default async function SetterLinkPage({ params, searchParams }: PageProps) {
  const { token } = await params;
  const { hecho } = await searchParams;
  const view = await loadSetterPage(token);
  if (!view) notFound();

  return (
    <main className="min-h-screen bg-background text-foreground">
      <div className="mx-auto w-full max-w-xl px-5 py-12">
        <p className="mb-8 text-sm font-bold text-cyan-100">OpenReply · Setter</p>
        {hecho && DONE[hecho] && <p className="mb-6 border border-white/10 bg-white/[0.06] p-4 text-sm text-white">{DONE[hecho]}</p>}
        {view.kind === "review" && <Review view={view} token={token} />}
        {view.kind === "call" && <Call view={view} token={token} />}
        {view.kind === "lessons" && <Lessons view={view} token={token} />}
      </div>
    </main>
  );
}
