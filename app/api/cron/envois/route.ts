import { timingSafeEqual } from "node:crypto";
import { runEnvois } from "@/lib/prospection";

export const runtime = "nodejs";
export const maxDuration = 60;
export const dynamic = "force-dynamic";

function same(given: string | null | undefined): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret || secret.length < 24 || !given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Appelé toutes les 2 à 5 minutes par un service de cron (cron-job.org, Vercel Cron…) :
//   https://<projet>.vercel.app/api/cron/envois?key=<CRON_SECRET>
//   ou en-tête « Authorization: Bearer <CRON_SECRET> » (Vercel Cron l'envoie tout seul).
// &dry=1 : dit ce qu'il ferait, sans rien envoyer ni écrire.
export async function GET(req: Request) {
  const url = new URL(req.url);
  const bearer = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (!same(url.searchParams.get("key")) && !same(bearer)) return new Response("Not found", { status: 404 });
  try {
    const report = await runEnvois({ dry: url.searchParams.get("dry") === "1" });
    return Response.json(report);
  } catch (e: any) {
    return Response.json({ error: String(e?.message ?? e) }, { status: 500 });
  }
}
