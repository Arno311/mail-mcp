import { createSign } from "node:crypto";

/**
 * Accès minimal à Google Sheets par compte de service (sans dépendance).
 * GOOGLE_SERVICE_ACCOUNT_JSON = le fichier JSON de la clé, collé sur une ligne.
 * La feuille doit être partagée (Éditeur) avec l'adresse client_email du compte de service.
 */
interface ServiceAccount {
  client_email: string;
  private_key: string;
}

function serviceAccount(): ServiceAccount {
  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (!raw) throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON manquant");
  let j: any;
  try {
    j = JSON.parse(raw);
  } catch {
    throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON n'est pas un JSON valide");
  }
  if (!j.client_email || !j.private_key) throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON : client_email et private_key requis");
  return { client_email: String(j.client_email), private_key: String(j.private_key).replace(/\\n/g, "\n") };
}

let cached: { token: string; exp: number } | null = null;

async function accessToken(): Promise<string> {
  if (cached && cached.exp > Date.now() + 60_000) return cached.token;
  const { client_email, private_key } = serviceAccount();
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const head = b64({ alg: "RS256", typ: "JWT" });
  const claim = b64({
    iss: client_email,
    scope: "https://www.googleapis.com/auth/spreadsheets",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  });
  const sig = createSign("RSA-SHA256").update(`${head}.${claim}`).sign(private_key).toString("base64url");
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${head}.${claim}.${sig}`,
    }),
  });
  if (!res.ok) throw new Error(`Google OAuth ${res.status} : ${(await res.text()).slice(0, 300)}`);
  const j = await res.json();
  cached = { token: j.access_token, exp: Date.now() + Number(j.expires_in ?? 3600) * 1000 };
  return cached.token;
}

const DEFAULT_SHEET = "14t2kxCWcNFCVLp8YmYTNqoWSov9N7tMHnORBNQFShvs";
const sheetId = () => process.env.PROSPECTION_SHEET_ID || DEFAULT_SHEET;
const base = () => `https://sheets.googleapis.com/v4/spreadsheets/${sheetId()}/values/`;

export async function getValues(range: string): Promise<string[][]> {
  const res = await fetch(`${base()}${encodeURIComponent(range)}?valueRenderOption=FORMATTED_VALUE`, {
    headers: { authorization: `Bearer ${await accessToken()}` },
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`Sheets lecture ${range} : ${res.status} ${(await res.text()).slice(0, 300)}`);
  const j = await res.json();
  return (j.values ?? []).map((row: unknown[]) => row.map((v) => (v == null ? "" : String(v))));
}

export async function setValues(range: string, values: (string | number)[][]): Promise<void> {
  const res = await fetch(`${base()}${encodeURIComponent(range)}?valueInputOption=RAW`, {
    method: "PUT",
    headers: { authorization: `Bearer ${await accessToken()}`, "content-type": "application/json" },
    body: JSON.stringify({ range, majorDimension: "ROWS", values }),
  });
  if (!res.ok) throw new Error(`Sheets écriture ${range} : ${res.status} ${(await res.text()).slice(0, 300)}`);
}
