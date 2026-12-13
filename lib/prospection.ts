import { buildRaw, findSpecialFolder, fromAddress, getAccount, smtpTransport, withImap } from "./mail";
import { getValues, setValues } from "./sheets";
import { zDate, zFormat, zParse, zParts } from "./zurich";

/**
 * Moteur d'envoi des mails programmés (onglet « Planning » de la feuille de prospection).
 * Colonnes : A Ligne (Feuille 1) · B Nom · C Mail · D Objet · E Corps · F Prévu le · G Statut · H Envoyé le · I Note.
 *
 * Rien ne part sans qu'Arnaud ait mis la ligne en « Programmé » depuis son artefact.
 * Un appel envoie AU PLUS un mail : appelé toutes les 2 à 5 minutes, l'écart de 90 s est garanti.
 * Règles anti-blocage Infomaniak : 90 s entre deux mails, 4 au plus en 3 h, rien entre 22 h et 6 h,
 * rien du 18 décembre au 5 janvier, arrêt de 3 h au premier refus, contrôle des mails non distribués.
 */

const MIN = 60_000;
const PLAN = "Planning";
const SHEET1 = "Feuille 1";
const REGLAGES = "Réglages";

const norm = (s: string) =>
  String(s ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "");

/**
 * Réglages lus à chaque passage dans l'onglet « Réglages » (A paramètre, B valeur).
 * Une valeur absente ou illisible garde sa valeur par défaut.
 */
export interface Settings {
  actif: boolean;
  maxParSession: number;
  session: number; // ms
  ecart: number; // ms
  pause: number; // ms
  heureDebut: number;
  heureFin: number;
  treve: [number, number, number, number] | null; // mois, jour début, mois, jour fin
  retardMax: number; // ms
  exclusions: RegExp;
  compte: string;
}

const DEFAULTS: Record<string, string> = {
  envois_actifs: "oui",
  max_mails_par_session: "4",
  duree_session_heures: "3",
  ecart_minimum_secondes: "90",
  pause_apres_refus_heures: "3",
  heure_debut: "6",
  heure_fin: "22",
  treve_debut: "18.12",
  treve_fin: "05.01",
  retard_max_heures: "12",
  exclusions: "ejma, hemu, aiglon, beau soleil, beau-soleil, gymnase du bugnon, gymnase de bussigny, eps bussigny, cov, ouest vaudois, jura",
  compte_expediteur: "pro",
};

export async function loadSettings(): Promise<Settings> {
  const raw: Record<string, string> = { ...DEFAULTS };
  try {
    for (const [k, v] of await getValues(`'${REGLAGES}'!A2:B40`)) if (k?.trim()) raw[k.trim()] = (v ?? "").trim();
  } catch {
    /* onglet absent : valeurs par défaut */
  }
  const num = (k: string) => {
    const v = parseFloat(String(raw[k]).replace(",", "."));
    const d = parseFloat(DEFAULTS[k]);
    return Number.isFinite(v) && v >= 0 ? v : d;
  };
  const dm = (s: string) => {
    const m = String(s ?? "").match(/(\d{1,2})[./-](\d{1,2})/);
    return m ? [+m[2], +m[1]] : null; // [mois, jour]
  };
  const a = dm(raw.treve_debut);
  const b = dm(raw.treve_fin);
  const mots = String(raw.exclusions ?? "")
    .split(",")
    .map((s) => norm(s).trim())
    .filter(Boolean)
    .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return {
    actif: !/^(non|no|0|off|false)$/i.test(String(raw.envois_actifs).trim()),
    maxParSession: Math.max(1, Math.round(num("max_mails_par_session"))),
    session: num("duree_session_heures") * 60 * MIN,
    ecart: num("ecart_minimum_secondes") * 1000,
    pause: num("pause_apres_refus_heures") * 60 * MIN,
    heureDebut: num("heure_debut"),
    heureFin: num("heure_fin"),
    treve: a && b ? [a[0], a[1], b[0], b[1]] : null,
    retardMax: num("retard_max_heures") * 60 * MIN,
    exclusions: mots.length ? new RegExp(`(^|[^a-z0-9])(${mots.join("|")})([^a-z0-9]|$)`) : /$^/,
    compte: raw.compte_expediteur || "pro",
  };
}

interface Row {
  row: number;
  quand: number;
  statut: string;
  envoye: number;
  note: string;
}

export interface Report {
  at: string;
  dry: boolean;
  action: string;
  details?: unknown;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function toHtml(text: string): string {
  let h = esc(text);
  for (const n of ["Arnaud Cormary", "Atelier Piano Léman"]) h = h.split(n).join(`<b>${n}</b>`);
  return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5">${h.replace(/\r?\n/g, "<br>")}</div>`;
}

const isNight = (now: number, S: Settings) => {
  const { h, mi } = zParts(now);
  const t = h + mi / 60;
  return S.heureDebut <= S.heureFin ? t >= S.heureFin || t < S.heureDebut : t >= S.heureFin && t < S.heureDebut;
};
const isTreve = (now: number, S: Settings) => {
  if (!S.treve) return false;
  const { m, d } = zParts(now);
  const cur = m * 100 + d;
  const deb = S.treve[0] * 100 + S.treve[1];
  const fin = S.treve[2] * 100 + S.treve[3];
  return deb <= fin ? cur >= deb && cur <= fin : cur >= deb || cur <= fin;
};

async function readRows(): Promise<Row[]> {
  const v = await getValues(`'${PLAN}'!F2:I1000`);
  return v
    .map((r, i) => ({ row: i + 2, quand: zParse(r[0]), statut: (r[1] ?? "").trim(), envoye: zParse(r[2]), note: r[3] ?? "" }))
    .filter((r) => r.statut);
}

/** Cherche dans la boîte de réception les retours d'erreur liés aux envois des dernières 24 h. */
async function checkBounces(rows: Row[], now: number, dry: boolean, S: Settings) {
  const recents = rows.filter((r) => r.statut === "Envoyé" && r.envoye && now - r.envoye < 24 * 60 * MIN);
  if (!recents.length) return [];
  const mails = await getValues(`'${PLAN}'!C2:C1000`);
  const mailOf = (row: number) => (mails[row - 2]?.[0] ?? "").trim().toLowerCase();
  const acc = getAccount(process.env.PROSPECTION_ACCOUNT || S.compte);
  const found: { row: number; mail: string; note: string; pause: boolean }[] = [];
  await withImap(acc, async (c) => {
    const lock = await c.getMailboxLock("INBOX");
    try {
      const uids = await c.search(
        {
          since: new Date(now - 26 * 60 * MIN),
          or: [
            { from: "mailer-daemon" },
            { from: "postmaster" },
            { subject: "Undelivered" },
            { subject: "non remis" },
            { subject: "Delivery Status" },
            { subject: "Returned mail" },
          ],
        },
        { uid: true },
      );
      for (const uid of (uids || []).slice(-15)) {
        const msg = await c.fetchOne(String(uid), { source: true, internalDate: true }, { uid: true });
        if (!msg || !msg.source) continue;
        const date = msg.internalDate ? new Date(msg.internalDate).getTime() : now;
        const text = msg.source.toString("utf8");
        const adrs = new Set((text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || []).map((a) => a.toLowerCase()));
        for (const r of recents) {
          const mail = mailOf(r.row);
          if (!mail || !adrs.has(mail) || date < r.envoye || found.some((f) => f.row === r.row)) continue;
          const diag = (text.match(/(Diagnostic-Code:[^\n]{0,200}|\b5\.\d\.\d+[^\n]{0,160}|\b550[^\n]{0,160})/i)?.[0] ?? "").replace(/\s+/g, " ").trim();
          const inconnu = /5\.1\.\d|unknown|does not exist|no such user|introuvable|inconnu/i.test(diag || text);
          const bloque = !inconnu && /spam|block|reject|5\.7\.\d|blacklist|policy/i.test(diag || text);
          const note = inconnu
            ? `Non distribué (adresse inconnue) : ${diag}`.slice(0, 300)
            : bloque
              ? `Refus du serveur destinataire (bounce) : ${diag}`.slice(0, 260) + ` : pause de ${S.pause / 3600000} h`
              : `Non distribué (bounce) : ${diag}`.slice(0, 300);
          found.push({ row: r.row, mail, note, pause: bloque });
        }
      }
    } finally {
      lock.release();
    }
  });
  if (!dry) for (const f of found) await setValues(`'${PLAN}'!G${f.row}:I${f.row}`, [["Erreur", zFormat(now), f.note]]);
  return found;
}

export async function runEnvois(opts: { dry?: boolean } = {}): Promise<Report> {
  const dry = !!opts.dry;
  const now = Date.now();
  const at = zFormat(now);
  const S = await loadSettings();
  if (!S.actif) return { at, dry, action: "envois automatiques désactivés (Réglages › envois_actifs)" };
  if (isTreve(now, S)) return { at, dry, action: "trêve (Réglages) : rien" };
  if (isNight(now, S)) return { at, dry, action: `hors horaires (${S.heureDebut} h – ${S.heureFin} h) : rien` };
  const WINDOW = S.session;

  let rows = await readRows();

  // 1. Retours d'erreur d'Infomaniak (mails non distribués).
  const bounces = await checkBounces(rows, now, dry, S).catch((e) => [{ erreur: String(e?.message ?? e) }]);
  if (bounces.length && !dry) rows = await readRows();

  // 2. Pause de 3 h après un refus.
  const refus = rows.filter((r) => r.statut === "Erreur" && r.envoye && /refus|pause de \d+(?:[.,]\d+)? h/i.test(r.note) && now - r.envoye < S.pause);
  if (refus.length) {
    const fin = Math.max(...refus.map((r) => r.envoye)) + S.pause;
    return { at, dry, action: `pause après un refus jusqu'à ${zFormat(fin, false)}`, details: { bounces } };
  }

  // 3. Plafonds : 4 mails en 3 h, 90 s entre deux.
  const faits = rows.filter((r) => r.statut === "Envoyé" && r.envoye).map((r) => r.envoye);
  const recents = faits.filter((t) => now - t < WINDOW).sort((a, b) => a - b);
  if (recents.length >= S.maxParSession)
    return { at, dry, action: `${S.maxParSession} mails déjà partis dans la session, reprise à ${zFormat(recents[0] + WINDOW, false)}`, details: { bounces } };
  const last = faits.length ? Math.max(...faits) : 0;
  if (now - last < S.ecart) return { at, dry, action: "écart minimum entre deux mails pas encore atteint", details: { bounces } };
  if (rows.some((r) => r.statut === "Envoi…" && r.quand && now - r.quand < 30 * MIN))
    return { at, dry, action: "un envoi est déjà en cours", details: { bounces } };

  // 4. Prochain mail programmé arrivé à échéance.
  const cand = rows
    .filter((r) => r.statut === "Programmé" && r.quand && r.quand <= now && now - r.quand < S.retardMax)
    .sort((a, b) => a.quand - b.quand)[0];
  if (!cand) return { at, dry, action: "rien à envoyer", details: { bounces } };

  const [line] = await getValues(`'${PLAN}'!A${cand.row}:G${cand.row}`);
  const [ligne, nom, mailRaw, objet, corps, , statut] = (line ?? []).concat(Array(7).fill("")).slice(0, 7);
  const mail = (mailRaw ?? "").trim();
  if (statut.trim() !== "Programmé") return { at, dry, action: `ligne ${cand.row} n'est plus programmée`, details: { bounces } };
  if (!mail || !objet || !corps) {
    if (!dry) await setValues(`'${PLAN}'!G${cand.row}:I${cand.row}`, [["Erreur", zFormat(now), "Adresse, objet ou texte manquant"]]);
    return { at, dry, action: `ligne ${cand.row} incomplète : mise en erreur` };
  }
  if (S.exclusions.test(norm(`${nom} ${mail}`))) {
    if (!dry) await setValues(`'${PLAN}'!G${cand.row}:I${cand.row}`, [["Erreur", "", "Exclu par les consignes : non envoyé"]]);
    return { at, dry, action: `${nom} exclu par les consignes` };
  }
  if (dry) return { at, dry, action: `enverrait maintenant « ${objet} » à ${nom} <${mail}> (ligne ${cand.row})`, details: { bounces } };

  // 5. Envoi : verrou, SMTP, copie dans Envoyés, mise à jour de la feuille.
  await setValues(`'${PLAN}'!G${cand.row}`, [["Envoi…"]]);
  const acc = getAccount(process.env.PROSPECTION_ACCOUNT || S.compte);
  const raw = await buildRaw({ from: fromAddress(acc), to: mail, subject: objet, text: corps, html: toHtml(corps) });
  let info: any;
  try {
    info = await smtpTransport(acc).sendMail({ envelope: { from: acc.user, to: [mail] }, raw });
  } catch (e: any) {
    const code = Number(e?.responseCode ?? 0);
    const msg = String(e?.response ?? e?.message ?? e).replace(/\s+/g, " ").slice(0, 200);
    if (code >= 500) {
      await setValues(`'${PLAN}'!G${cand.row}:I${cand.row}`, [["Erreur", zFormat(Date.now()), `Refus du serveur (${msg}) : pause de ${S.pause / 3600000} h`]]);
      return { at, dry, action: `REFUS du serveur pour ${nom} : pause`, details: { code, msg } };
    }
    await setValues(`'${PLAN}'!G${cand.row}:I${cand.row}`, [["Programmé", "", `Nouvelle tentative au prochain passage : ${msg}`]]);
    return { at, dry, action: `échec temporaire pour ${nom}, nouvel essai au prochain passage`, details: { msg } };
  }
  const accepted = (info?.accepted ?? []).map((a: unknown) => String(typeof a === "object" && a ? (a as any).address : a).toLowerCase());
  const rejected = info?.rejected ?? [];
  if (rejected.length || !accepted.includes(mail.toLowerCase())) {
    await setValues(`'${PLAN}'!G${cand.row}:I${cand.row}`, [["Erreur", zFormat(Date.now()), `Refus du serveur (adresse rejetée) : pause de ${S.pause / 3600000} h`]]);
    return { at, dry, action: `REFUS : ${mail} rejeté par le serveur, pause`, details: { accepted, rejected } };
  }
  const sentAt = Date.now();
  await setValues(`'${PLAN}'!G${cand.row}:H${cand.row}`, [["Envoyé", zFormat(sentAt)]]);

  // Copie dans Envoyés (comme send_email) — ne bloque pas si elle échoue.
  if (acc.saveSentCopy)
    await withImap(acc, async (c) => {
      const sent = await findSpecialFolder(c, "\\Sent");
      if (sent) await c.append(sent, raw, ["\\Seen"]);
    }).catch(() => undefined);

  // Feuille 1 : état et date du dernier contact, si la ligne correspond bien à cette adresse.
  const n = parseInt(ligne, 10);
  let feuille1 = "non mise à jour";
  if (n > 1) {
    const [[c1] = [""]] = await getValues(`'${SHEET1}'!C${n}`);
    if ((c1 ?? "").toLowerCase().includes(mail.toLowerCase())) {
      const etat = /^re\s*:/i.test(objet) ? "Relancé" : "Mail envoyé";
      await setValues(`'${SHEET1}'!F${n}`, [[etat]]);
      await setValues(`'${SHEET1}'!I${n}`, [[zDate(sentAt)]]);
      feuille1 = etat;
    }
  }
  return { at, dry, action: `envoyé : « ${objet} » à ${nom} <${mail}>`, details: { row: cand.row, feuille1, bounces } };
}
