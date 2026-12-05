import { simpleParser } from "mailparser";
import { z } from "zod";
import type Mail from "nodemailer/lib/mailer";
import {
  type Account,
  buildRaw,
  getAccount,
  getAccounts,
  findSpecialFolder,
  fromAddress,
  htmlToText,
  listAttachments,
  resolveFolder,
  smtpTransport,
  withImap,
} from "./mail";

// Type minimal du serveur passé par createMcpHandler (évite de dépendre des types internes du SDK).
type Server = {
  registerTool: (
    name: string,
    def: {
      title?: string;
      description: string;
      inputSchema: z.ZodType;
      annotations?: Record<string, boolean>;
    },
    cb: (args: any) => Promise<ToolResult>,
  ) => unknown;
};

type ToolResult = {
  content: Array<
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
    | { type: "resource"; resource: { uri: string; mimeType: string; blob: string } }
  >;
  isError?: boolean;
};

const MAX_BODY_CHARS = 20_000;
const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;

const text = (t: string): ToolResult => ({ content: [{ type: "text", text: t }] });
const json = (o: unknown): ToolResult => text(JSON.stringify(o, null, 2));

function safe<A>(fn: (args: A) => Promise<ToolResult>) {
  return async (args: A): Promise<ToolResult> => {
    try {
      return await fn(args);
    } catch (e) {
      const err = e as any;
      const parts = [e instanceof Error ? e.message : String(e)];
      if (err?.authenticationFailed) parts.push("authentification refusée (mot de passe incorrect ou mot de passe d'application requis)");
      if (err?.responseText) parts.push(`réponse serveur : ${err.responseText}`);
      if (err?.serverResponseCode) parts.push(`code : ${err.serverResponseCode}`);
      if (err?.code && typeof err.code === "string") parts.push(`code réseau : ${err.code}`);
      const msg = parts.join(" — ");
      return { content: [{ type: "text", text: `Erreur : ${msg}` }], isError: true };
    }
  };
}

const addr = (list?: { name?: string; address?: string }[]) =>
  (list ?? []).map((a) => (a.name ? `${a.name} <${a.address}>` : a.address)).join(", ");

const accountArg = z
  .string()
  .optional()
  .describe("Identifiant du compte (voir list_accounts). Facultatif s'il n'y a qu'un compte.");

const folderArg = z
  .string()
  .optional()
  .describe(
    'Dossier IMAP. Défaut "INBOX". Alias acceptés : sent/envoyés, drafts/brouillons, trash/corbeille, archive, spam.',
  );

const attachmentInput = z
  .object({
    filename: z.string().describe("Nom du fichier tel qu'il apparaîtra au destinataire"),
    content_base64: z.string().optional().describe("Contenu du fichier encodé en base64"),
    text: z.string().optional().describe("Contenu texte brut (pour .txt, .csv, .md…)"),
    url: z.string().url().optional().describe("URL https publique d'où télécharger le fichier"),
    from_email: z
      .object({ account: z.string().optional(), folder: z.string().optional(), uid: z.number().int(), part: z.string() })
      .optional()
      .describe("Réutiliser une pièce jointe d'un mail existant (part donné par read_email)"),
    content_type: z.string().optional(),
  })
  .describe("Une seule source parmi content_base64, text, url, from_email");

type AttachmentArg = z.infer<typeof attachmentInput>;

async function resolveAttachments(atts: AttachmentArg[] | undefined, defaultAcc?: Account): Promise<Mail.Attachment[]> {
  if (!atts?.length) return [];
  const out: Mail.Attachment[] = [];
  for (const a of atts) {
    if (a.content_base64) {
      out.push({ filename: a.filename, content: Buffer.from(a.content_base64, "base64"), contentType: a.content_type });
    } else if (a.text !== undefined) {
      out.push({ filename: a.filename, content: a.text, contentType: a.content_type });
    } else if (a.url) {
      if (!a.url.startsWith("https://")) throw new Error(`URL non https refusée : ${a.url}`);
      const res = await fetch(a.url);
      if (!res.ok) throw new Error(`Téléchargement échoué (${res.status}) : ${a.url}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > MAX_ATTACHMENT_BYTES) throw new Error(`Fichier trop gros : ${a.filename}`);
      out.push({ filename: a.filename, content: buf, contentType: a.content_type ?? res.headers.get("content-type") ?? undefined });
    } else if (a.from_email) {
      const { folder, uid, part } = a.from_email;
      const buf = await withImap(getAccount(a.from_email.account ?? defaultAcc?.id), async (c) => {
        const path = await resolveFolder(c, folder);
        const lock = await c.getMailboxLock(path);
        try {
          const dl = await c.download(String(uid), part, { uid: true });
          if (!dl?.content) throw new Error(`Pièce jointe ${part} introuvable (UID ${uid})`);
          const chunks: Buffer[] = [];
          for await (const ch of dl.content) chunks.push(ch as Buffer);
          return Buffer.concat(chunks);
        } finally {
          lock.release();
        }
      });
      out.push({ filename: a.filename, content: buf, contentType: a.content_type });
    } else {
      throw new Error(`Aucune source fournie pour la pièce jointe ${a.filename}`);
    }
  }
  return out;
}

const composeSchema = {
  account: z.string().optional().describe("Compte expéditeur (voir list_accounts). Obligatoire s'il y a plusieurs comptes."),
  to: z.array(z.string()).min(1).describe("Destinataires"),
  cc: z.array(z.string()).optional(),
  bcc: z.array(z.string()).optional(),
  subject: z.string(),
  body: z.string().describe("Corps du message en texte brut"),
  html: z.string().optional().describe("Version HTML facultative du corps"),
  attachments: z.array(attachmentInput).optional(),
  reply_to_uid: z.number().int().optional().describe("UID du mail auquel on répond (ajoute In-Reply-To/References)"),
  reply_to_folder: z.string().optional().describe('Dossier du mail auquel on répond (défaut "INBOX")'),
};

type ComposeArgs = z.infer<z.ZodObject<typeof composeSchema>>;

async function buildMessage(acc: Account, args: ComposeArgs): Promise<Mail.Options> {
  const options: Mail.Options = {
    from: fromAddress(acc),
    to: args.to,
    cc: args.cc,
    bcc: args.bcc,
    subject: args.subject,
    text: args.body,
    html: args.html,
    attachments: await resolveAttachments(args.attachments, acc),
    date: new Date(),
  };
  if (args.reply_to_uid) {
    const ref = await withImap(acc, async (c) => {
      const path = await resolveFolder(c, args.reply_to_folder);
      const lock = await c.getMailboxLock(path);
      try {
        const m = await c.fetchOne(String(args.reply_to_uid), { envelope: true, headers: ["references"] }, { uid: true });
        if (!m) throw new Error(`Mail UID ${args.reply_to_uid} introuvable dans ${path}`);
        const refsHeader = m.headers?.toString().replace(/^references:\s*/i, "").replace(/\r?\n\s+/g, " ").trim();
        return { messageId: m.envelope?.messageId, references: refsHeader };
      } finally {
        lock.release();
      }
    });
    if (ref.messageId) {
      options.inReplyTo = ref.messageId;
      options.references = [ref.references, ref.messageId].filter(Boolean).join(" ");
    }
  }
  return options;
}

export function registerTools(server: Server) {
  server.registerTool(
    "list_accounts",
    {
      title: "Lister les comptes mail",
      description: "Liste les boîtes mail connectées (identifiant, adresse, fournisseur). À appeler en premier pour savoir quel 'account' utiliser.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    safe(async () =>
      json(getAccounts().map((a) => ({ account: a.id, address: a.user, provider: a.provider, from_name: a.fromName ?? null }))),
    ),
  );

  server.registerTool(
    "list_folders",
    {
      title: "Lister les dossiers",
      description: "Liste les dossiers d'un compte mail avec le nombre de messages et de non lus.",
      inputSchema: z.object({ account: accountArg }),
      annotations: { readOnlyHint: true },
    },
    safe(async (a: any) =>
      withImap(getAccount(a.account), async (c) => {
        const list = await c.list({ statusQuery: { messages: true, unseen: true } });
        return json(
          list.map((f) => ({
            path: f.path,
            special: f.specialUse ?? null,
            messages: f.status?.messages,
            unseen: f.status?.unseen,
          })),
        );
      }),
    ),
  );

  server.registerTool(
    "search_emails",
    {
      title: "Chercher des mails",
      description:
        "Cherche des mails dans un dossier. Sans critère, renvoie les plus récents. Résultats triés du plus récent au plus ancien. Utiliser l'uid renvoyé avec read_email.",
      inputSchema: z.object({
        account: accountArg,
        folder: folderArg,
        from: z.string().optional(),
        to: z.string().optional(),
        subject: z.string().optional(),
        text: z.string().optional().describe("Texte recherché dans le corps et les en-têtes"),
        since: z.string().optional().describe("Date ISO (AAAA-MM-JJ), inclusive"),
        before: z.string().optional().describe("Date ISO (AAAA-MM-JJ), exclusive"),
        unread_only: z.boolean().optional(),
        flagged_only: z.boolean().optional(),
        limit: z.number().int().min(1).max(100).optional().describe("Défaut 20"),
      }),
      annotations: { readOnlyHint: true },
    },
    safe(async (a: any) =>
      withImap(getAccount(a.account), async (c) => {
        const path = await resolveFolder(c, a.folder);
        const lock = await c.getMailboxLock(path, { readOnly: true });
        try {
          const query: Record<string, unknown> = {};
          if (a.from) query.from = a.from;
          if (a.to) query.to = a.to;
          if (a.subject) query.subject = a.subject;
          if (a.text) query.text = a.text;
          if (a.since) query.since = new Date(a.since);
          if (a.before) query.before = new Date(a.before);
          if (a.unread_only) query.seen = false;
          if (a.flagged_only) query.flagged = true;
          if (Object.keys(query).length === 0) query.all = true;

          const uids = (await c.search(query, { uid: true })) || [];
          const picked = uids.sort((x, y) => y - x).slice(0, a.limit ?? 20);
          if (picked.length === 0) return json({ folder: path, total: 0, emails: [] });

          const rows: any[] = [];
          for await (const m of c.fetch(picked.join(","), { envelope: true, flags: true, bodyStructure: true, size: true, internalDate: true }, { uid: true })) {
            rows.push({
              uid: m.uid,
              date: (m.envelope?.date ?? m.internalDate)?.toString(),
              from: addr(m.envelope?.from),
              to: addr(m.envelope?.to),
              subject: m.envelope?.subject ?? "(sans objet)",
              unread: !m.flags?.has("\\Seen"),
              flagged: m.flags?.has("\\Flagged") ?? false,
              attachments: listAttachments(m.bodyStructure).map((x) => x.filename),
              size_kb: Math.round((m.size ?? 0) / 1024),
            });
          }
          rows.sort((x, y) => y.uid - x.uid);
          return json({ folder: path, total: uids.length, emails: rows });
        } finally {
          lock.release();
        }
      }),
    ),
  );

  server.registerTool(
    "read_email",
    {
      title: "Lire un mail",
      description:
        "Lit un mail complet (en-têtes, corps texte, liste des pièces jointes avec leur 'part'). Ne marque pas le mail comme lu sauf si mark_as_read=true.",
      inputSchema: z.object({
        account: accountArg,
        uid: z.number().int(),
        folder: folderArg,
        mark_as_read: z.boolean().optional(),
      }),
      annotations: { readOnlyHint: false },
    },
    safe(async (a: any) =>
      withImap(getAccount(a.account), async (c) => {
        const path = await resolveFolder(c, a.folder);
        const lock = await c.getMailboxLock(path);
        try {
          const m = await c.fetchOne(String(a.uid), { source: true, bodyStructure: true, flags: true }, { uid: true });
          if (!m || !m.source) throw new Error(`Mail UID ${a.uid} introuvable dans ${path}`);
          const parsed = await simpleParser(m.source);
          let body = parsed.text ?? (parsed.html ? htmlToText(parsed.html) : "");
          const truncated = body.length > MAX_BODY_CHARS;
          if (truncated) body = body.slice(0, MAX_BODY_CHARS) + "\n…[tronqué]";
          if (a.mark_as_read) await c.messageFlagsAdd(String(a.uid), ["\\Seen"], { uid: true });
          const fmt = (v: any) => (v ? (Array.isArray(v) ? v.map((x) => x.text).join(", ") : v.text) : "");
          return json({
            folder: path,
            uid: a.uid,
            date: parsed.date?.toISOString(),
            from: fmt(parsed.from),
            to: fmt(parsed.to),
            cc: fmt(parsed.cc),
            reply_to: fmt(parsed.replyTo),
            subject: parsed.subject,
            message_id: parsed.messageId,
            unread: !m.flags?.has("\\Seen") && !a.mark_as_read,
            attachments: listAttachments(m.bodyStructure),
            body,
          });
        } finally {
          lock.release();
        }
      }),
    ),
  );

  server.registerTool(
    "get_attachment",
    {
      title: "Ouvrir une pièce jointe",
      description:
        "Télécharge une pièce jointe (part donné par read_email). Texte renvoyé en clair, images affichées, autres fichiers (PDF…) renvoyés en base64.",
      inputSchema: z.object({ account: accountArg, uid: z.number().int(), part: z.string(), folder: folderArg }),
      annotations: { readOnlyHint: true },
    },
    safe(async (a: any) =>
      withImap(getAccount(a.account), async (c) => {
        const path = await resolveFolder(c, a.folder);
        const lock = await c.getMailboxLock(path, { readOnly: true });
        try {
          const dl = await c.download(String(a.uid), a.part, { uid: true, maxBytes: MAX_ATTACHMENT_BYTES });
          if (!dl?.content || !dl.meta) throw new Error(`Pièce jointe ${a.part} introuvable (UID ${a.uid})`);
          const chunks: Buffer[] = [];
          for await (const ch of dl.content) chunks.push(ch as Buffer);
          const buf = Buffer.concat(chunks);
          const mime = dl.meta.contentType || "application/octet-stream";
          const name = dl.meta.filename ?? `part-${a.part}`;
          if (mime.startsWith("text/") || /json|xml|csv/.test(mime)) {
            return text(`${name} (${mime})\n\n${buf.toString("utf8")}`);
          }
          if (mime.startsWith("image/")) {
            return { content: [{ type: "text", text: name }, { type: "image", data: buf.toString("base64"), mimeType: mime }] };
          }
          return {
            content: [
              { type: "text", text: `${name} (${mime}, ${Math.round(buf.length / 1024)} Ko)` },
              { type: "resource", resource: { uri: `imap://${encodeURIComponent(path)}/${a.uid}/${a.part}/${encodeURIComponent(name)}`, mimeType: mime, blob: buf.toString("base64") } },
            ],
          };
        } finally {
          lock.release();
        }
      }),
    ),
  );

  server.registerTool(
    "send_email",
    {
      title: "Envoyer un mail",
      description:
        "Envoie un mail depuis le compte choisi (account) et en garde une copie dans Envoyés. Toujours montrer le texte, les destinataires et les pièces jointes à l'utilisateur et attendre son accord avant d'appeler cet outil. Pour répondre, passer reply_to_uid.",
      inputSchema: z.object(composeSchema),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    safe(async (a: ComposeArgs) => {
      const acc = getAccount(a.account);
      const options = await buildMessage(acc, a);
      const raw = await buildRaw(options);
      const rcpt = [...a.to, ...(a.cc ?? []), ...(a.bcc ?? [])];
      const info = await smtpTransport(acc).sendMail({ envelope: { from: acc.user, to: rcpt }, raw });
      let savedTo: string | null = null;
      await withImap(acc, async (c) => {
        const sent = acc.saveSentCopy ? await findSpecialFolder(c, "\\Sent") : null;
        if (sent) {
          await c.append(sent, raw, ["\\Seen"]);
          savedTo = sent;
        }
        if (a.reply_to_uid) {
          const path = await resolveFolder(c, a.reply_to_folder);
          const lock = await c.getMailboxLock(path);
          try {
            await c.messageFlagsAdd(String(a.reply_to_uid), ["\\Answered"], { uid: true });
          } finally {
            lock.release();
          }
        }
      }).catch(() => undefined);
      return json({ sent: true, account: acc.id, from: acc.user, message_id: info.messageId, accepted: info.accepted, rejected: info.rejected, copy_saved_in: savedTo });
    }),
  );

  server.registerTool(
    "save_draft",
    {
      title: "Enregistrer un brouillon",
      description:
        "Enregistre le mail dans Brouillons sans l'envoyer (relisible et envoyable depuis l'app Infomaniak Mail).",
      inputSchema: z.object(composeSchema),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    safe(async (a: ComposeArgs) => {
      const acc = getAccount(a.account);
      const raw = await buildRaw(await buildMessage(acc, a));
      return withImap(acc, async (c) => {
        const drafts = await findSpecialFolder(c, "\\Drafts");
        if (!drafts) throw new Error("Dossier Brouillons introuvable");
        const res = await c.append(drafts, raw, ["\\Draft", "\\Seen"]);
        return json({ saved: true, folder: drafts, uid: res && typeof res === "object" ? res.uid : undefined });
      });
    }),
  );

  server.registerTool(
    "move_emails",
    {
      title: "Déplacer des mails",
      description:
        "Déplace un ou plusieurs mails vers un autre dossier (ex. trash/corbeille, archive, ou un chemin de dossier). Ne supprime jamais définitivement.",
      inputSchema: z.object({
        account: accountArg,
        uids: z.array(z.number().int()).min(1),
        folder: folderArg,
        destination: z.string().describe("Dossier cible ou alias (trash, archive, spam, inbox…)"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    safe(async (a: any) =>
      withImap(getAccount(a.account), async (c) => {
        const src = await resolveFolder(c, a.folder);
        const dst = await resolveFolder(c, a.destination);
        const lock = await c.getMailboxLock(src);
        try {
          const res = await c.messageMove(a.uids.join(","), dst, { uid: true });
          return json({ moved: a.uids.length, from: src, to: dst, ok: Boolean(res) });
        } finally {
          lock.release();
        }
      }),
    ),
  );

  server.registerTool(
    "set_flags",
    {
      title: "Marquer des mails",
      description: "Marque des mails comme lus/non lus et/ou suivis (drapeau).",
      inputSchema: z.object({
        account: accountArg,
        uids: z.array(z.number().int()).min(1),
        folder: folderArg,
        read: z.boolean().optional(),
        flagged: z.boolean().optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    safe(async (a: any) =>
      withImap(getAccount(a.account), async (c) => {
        const path = await resolveFolder(c, a.folder);
        const lock = await c.getMailboxLock(path);
        try {
          const range = a.uids.join(",");
          if (a.read === true) await c.messageFlagsAdd(range, ["\\Seen"], { uid: true });
          if (a.read === false) await c.messageFlagsRemove(range, ["\\Seen"], { uid: true });
          if (a.flagged === true) await c.messageFlagsAdd(range, ["\\Flagged"], { uid: true });
          if (a.flagged === false) await c.messageFlagsRemove(range, ["\\Flagged"], { uid: true });
          return json({ updated: a.uids.length, folder: path });
        } finally {
          lock.release();
        }
      }),
    ),
  );
}
