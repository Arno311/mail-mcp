import { ImapFlow, type ListResponse, type MessageStructureObject } from "imapflow";
import nodemailer from "nodemailer";
import MailComposer from "nodemailer/lib/mail-composer";
import type Mail from "nodemailer/lib/mailer";

export type Provider = "infomaniak" | "gmail" | "custom";

export interface Account {
  id: string;
  user: string;
  password: string;
  fromName?: string;
  provider: Provider;
  imapHost: string;
  imapPort: number;
  smtpHost: string;
  smtpPort: number;
  /** Gmail range déjà une copie dans Envoyés : ne pas la dupliquer. */
  saveSentCopy: boolean;
}

const PRESETS: Record<"infomaniak" | "gmail", Pick<Account, "imapHost" | "imapPort" | "smtpHost" | "smtpPort" | "saveSentCopy">> = {
  infomaniak: { imapHost: "mail.infomaniak.com", imapPort: 993, smtpHost: "mail.infomaniak.com", smtpPort: 465, saveSentCopy: true },
  gmail: { imapHost: "imap.gmail.com", imapPort: 993, smtpHost: "smtp.gmail.com", smtpPort: 465, saveSentCopy: false },
};

let cache: Account[] | null = null;

/**
 * Comptes lus depuis MAIL_ACCOUNTS (JSON), par ex. :
 * [{"id":"pro","provider":"infomaniak","user":"contact@x.ch","password":"…","fromName":"Atelier Piano Léman"},
 *  {"id":"perso","provider":"gmail","user":"moi@gmail.com","password":"<mot de passe d'application>"}]
 * Repli : MAIL_USER / MAIL_PASSWORD / MAIL_FROM_NAME → un seul compte "pro" Infomaniak.
 */
export function getAccounts(): Account[] {
  if (cache) return cache;
  const raw = process.env.MAIL_ACCOUNTS;
  let list: any[];
  if (raw) {
    try {
      list = JSON.parse(raw);
    } catch {
      throw new Error("MAIL_ACCOUNTS n'est pas un JSON valide");
    }
    if (!Array.isArray(list) || list.length === 0) throw new Error("MAIL_ACCOUNTS doit être une liste non vide");
  } else if (process.env.MAIL_USER && process.env.MAIL_PASSWORD) {
    list = [{ id: "pro", provider: "infomaniak", user: process.env.MAIL_USER, password: process.env.MAIL_PASSWORD, fromName: process.env.MAIL_FROM_NAME }];
  } else {
    throw new Error("Aucun compte configuré (variable MAIL_ACCOUNTS manquante)");
  }
  const seen = new Set<string>();
  cache = list.map((a, i) => {
    if (!a.user || !a.password) throw new Error(`Compte n°${i + 1} : user et password obligatoires`);
    const user = String(a.user);
    const provider: Provider = a.provider ?? (/@(gmail|googlemail)\.com$/i.test(user) ? "gmail" : "infomaniak");
    const id = String(a.id ?? user).toLowerCase();
    if (seen.has(id)) throw new Error(`Identifiant de compte en double : ${id}`);
    seen.add(id);
    const base =
      provider === "custom"
        ? { imapHost: a.imapHost, imapPort: a.imapPort ?? 993, smtpHost: a.smtpHost, smtpPort: a.smtpPort ?? 465, saveSentCopy: true }
        : PRESETS[provider];
    if (!base?.imapHost || !base?.smtpHost) throw new Error(`Compte ${id} : imapHost et smtpHost requis pour provider "custom"`);
    return {
      id,
      user,
      password: String(a.password),
      fromName: a.fromName,
      provider,
      ...base,
      saveSentCopy: a.saveSentCopy ?? base.saveSentCopy,
    };
  });
  return cache;
}

export function getAccount(id: string | undefined): Account {
  const accounts = getAccounts();
  if (!id) {
    if (accounts.length === 1) return accounts[0];
    throw new Error(`Préciser le compte (account) parmi : ${accounts.map((a) => a.id).join(", ")}`);
  }
  const key = id.toLowerCase();
  const acc = accounts.find((a) => a.id === key || a.user.toLowerCase() === key);
  if (!acc) throw new Error(`Compte inconnu : ${id}. Comptes : ${accounts.map((a) => a.id).join(", ")}`);
  return acc;
}

/** Ouvre une connexion IMAP sur le compte, exécute fn, ferme proprement. */
export async function withImap<T>(acc: Account, fn: (client: ImapFlow) => Promise<T>): Promise<T> {
  const client = new ImapFlow({
    host: acc.imapHost,
    port: acc.imapPort,
    secure: acc.imapPort === 993,
    auth: { user: acc.user, pass: acc.password },
    logger: false,
    socketTimeout: 60_000,
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.logout().catch(() => client.close());
  }
}

export type SpecialFolder = "\\Sent" | "\\Drafts" | "\\Trash" | "\\Archive" | "\\Junk";

const FALLBACK_NAMES: Record<SpecialFolder, string[]> = {
  "\\Sent": ["Sent", "Sent Messages", "Envoyés", "INBOX.Sent", "[Gmail]/Sent Mail"],
  "\\Drafts": ["Drafts", "Brouillons", "INBOX.Drafts"],
  "\\Trash": ["Trash", "Corbeille", "INBOX.Trash"],
  "\\Archive": ["Archive", "Archives", "INBOX.Archive"],
  "\\Junk": ["Spam", "Junk", "INBOX.Spam"],
};

export async function findSpecialFolder(
  client: ImapFlow,
  use: SpecialFolder,
  list?: ListResponse[],
): Promise<string | null> {
  const folders = list ?? (await client.list());
  const bySpecial = folders.find((f) => f.specialUse === use);
  if (bySpecial) return bySpecial.path;
  const names = FALLBACK_NAMES[use].map((n) => n.toLowerCase());
  const byName = folders.find(
    (f) => names.includes(f.path.toLowerCase()) || names.includes(f.name.toLowerCase()),
  );
  return byName?.path ?? null;
}

/** Résout "inbox", "sent", "drafts", "trash", "archive", "spam" vers le vrai chemin IMAP. */
export async function resolveFolder(client: ImapFlow, folder: string | undefined): Promise<string> {
  const f = (folder ?? "INBOX").trim();
  const alias: Record<string, SpecialFolder> = {
    sent: "\\Sent",
    envoyés: "\\Sent",
    envoyes: "\\Sent",
    drafts: "\\Drafts",
    brouillons: "\\Drafts",
    trash: "\\Trash",
    corbeille: "\\Trash",
    archive: "\\Archive",
    archives: "\\Archive",
    spam: "\\Junk",
    junk: "\\Junk",
  };
  if (f.toLowerCase() === "inbox") return "INBOX";
  const special = alias[f.toLowerCase()];
  if (special) {
    const path = await findSpecialFolder(client, special);
    if (path) return path;
  }
  return f;
}

export interface AttachmentInfo {
  part: string;
  filename: string;
  contentType: string;
  size: number;
}

/** Parcourt la bodyStructure pour lister les pièces jointes sans télécharger le message. */
export function listAttachments(node: MessageStructureObject | undefined): AttachmentInfo[] {
  const out: AttachmentInfo[] = [];
  const walk = (n: MessageStructureObject) => {
    const filename =
      n.dispositionParameters?.filename ?? n.parameters?.name ?? undefined;
    const isAttachment =
      n.disposition === "attachment" || (filename && !n.type.startsWith("multipart/"));
    if (isAttachment && n.part) {
      out.push({
        part: n.part,
        filename: filename ?? `piece-jointe-${n.part}`,
        contentType: n.type,
        size: n.size ?? 0,
      });
    }
    n.childNodes?.forEach(walk);
  };
  if (node) walk(node);
  return out;
}

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function smtpTransport(acc: Account) {
  return nodemailer.createTransport({
    host: acc.smtpHost,
    port: acc.smtpPort,
    secure: acc.smtpPort === 465,
    auth: { user: acc.user, pass: acc.password },
  });
}

/** Construit le message MIME brut (utilisé pour l'envoi SMTP et la copie IMAP dans Envoyés/Brouillons). */
export async function buildRaw(options: Mail.Options): Promise<Buffer> {
  const composer = new MailComposer(options);
  return composer.compile().build();
}

export function fromAddress(acc: Account) {
  return acc.fromName ? { name: acc.fromName, address: acc.user } : acc.user;
}
