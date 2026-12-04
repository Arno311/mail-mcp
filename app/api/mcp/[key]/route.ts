import { timingSafeEqual } from "node:crypto";
import { createMcpHandler } from "mcp-handler";
import { registerTools } from "@/lib/tools";

export const runtime = "nodejs";
export const maxDuration = 60;
export const dynamic = "force-dynamic";

const handler = createMcpHandler(
  (server) => {
    registerTools(server as any);
  },
  { serverInfo: { name: "atelier-piano-leman-mail", version: "1.0.0" } },
);

function sameSecret(given: string | undefined): boolean {
  const secret = process.env.MCP_SECRET;
  if (!secret || secret.length < 24 || !given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

// URL du connecteur : https://<projet>.vercel.app/api/mcp/<MCP_SECRET>
// (Claude.ai ne permet pas d'en-tête perso ; le secret est donc dans le chemin.
//  Un en-tête "Authorization: Bearer <MCP_SECRET>" est aussi accepté pour Claude Code.)
async function guarded(req: Request, ctx: { params: Promise<{ key: string }> }) {
  const { key } = await ctx.params;
  const bearer = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (!sameSecret(key) && !sameSecret(bearer)) {
    return new Response("Not found", { status: 404 });
  }
  return handler(req);
}

export { guarded as GET, guarded as POST, guarded as DELETE };
