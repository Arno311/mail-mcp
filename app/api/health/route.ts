import { createHash } from "node:crypto";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Diagnostic sans fuite : longueur du secret et 6 premiers caractères de son empreinte SHA-256.
export async function GET() {
  const s = process.env.MCP_SECRET ?? "";
  let accounts: string[] | string = [];
  try {
    accounts = JSON.parse(process.env.MAIL_ACCOUNTS ?? "[]").map((a: any) => a.id ?? a.user);
  } catch {
    accounts = "MAIL_ACCOUNTS invalide";
  }
  return Response.json({
    secret_defini: s.length > 0,
    secret_longueur: s.length,
    secret_assez_long: s.length >= 24,
    secret_empreinte: s ? createHash("sha256").update(s).digest("hex").slice(0, 6) : null,
    secret_espaces_debut_fin: s !== s.trim(),
    comptes: accounts,
  });
}
