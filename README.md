# Connecteur mail multi-comptes (Infomaniak, Gmail, tout IMAP → Claude)

Serveur MCP hébergé sur Vercel. Claude lit, cherche, range et envoie des mails depuis chacune de tes boîtes, pièces jointes comprises. Chaque compte reste séparé : Claude choisit le compte (`account`) à chaque action.

## Outils exposés

| Outil | Rôle |
|---|---|
| `list_accounts` | Boîtes connectées et leur identifiant |
| `list_folders` | Dossiers + nombre de messages / non lus |
| `search_emails` | Recherche (expéditeur, objet, texte, dates, non lus…), plus récents d'abord |
| `read_email` | Mail complet + liste des pièces jointes (`part`). Ne marque pas comme lu par défaut |
| `get_attachment` | Ouvre une pièce jointe (texte, image, PDF en base64) |
| `send_email` | Envoi SMTP + copie dans Envoyés. Réponse en fil avec `reply_to_uid` |
| `save_draft` | Dépose dans Brouillons sans envoyer |
| `move_emails` | Déplace (corbeille, archive, spam, dossier). Jamais de suppression définitive |
| `set_flags` | Lu / non lu / drapeau |

Pièces jointes à l'envoi : `content_base64`, `text`, `url` (https), ou `from_email` (réutiliser la PJ d'un mail reçu, ex. transférer un devis).

## Déploiement (≈10 min)

1. **Mots de passe dédiés, un par boîte**
   - Infomaniak : Manager › Service Mail › l'adresse › créer un mot de passe supplémentaire.
   - Gmail : validation en 2 étapes activée, puis Compte Google › Sécurité › Mots de passe des applications.
   - Autre fournisseur IMAP : `"provider":"custom"` + `imapHost`, `imapPort`, `smtpHost`, `smtpPort`.
   - Outlook/Hotmail perso : non pris en charge (Microsoft a coupé l'accès par mot de passe).
2. **Secret** — chaîne aléatoire de 24 caractères minimum (`openssl rand -hex 24`).
3. **GitHub** — dépôt privé `mail-mcp` contenant ce dossier.
4. **Vercel** — Add New › Project › importe le dépôt. *Environment Variables* :
   - `MAIL_ACCOUNTS` = la liste JSON sur une ligne (modèle dans `.env.example`) :
     ```json
     [{"id":"pro","provider":"infomaniak","user":"contact@atelierpianoleman.ch","password":"…","fromName":"Atelier Piano Léman"},
      {"id":"perso","provider":"gmail","user":"toi@gmail.com","password":"…"}]
     ```
   - `MCP_SECRET` = secret de l'étape 2

   Deploy.
5. **Test** — `https://<projet>.vercel.app/` doit afficher `OK`.
6. **Claude** — Réglages › Connecteurs › ajouter un connecteur personnalisé, URL :
   ```
   https://<projet>.vercel.app/api/mcp/<MCP_SECRET>
   ```
   Claude Code : `claude mcp add --transport http mail-pro https://<projet>.vercel.app/api/mcp/<MCP_SECRET>`

## Sécurité

- L'URL contient le secret : quiconque l'a peut lire et envoyer tes mails pro. Ne la partage pas. En cas de fuite : change `MCP_SECRET` dans Vercel, redéploie, mets à jour l'URL dans Claude.
- Mauvais secret → réponse 404 (le point d'accès ne se signale pas).
- Révoquer une boîte : supprimer son mot de passe dédié chez le fournisseur. Ajouter une boîte : compléter `MAIL_ACCOUNTS` dans Vercel puis Redeploy.
- `send_email` demande à Claude de te montrer le mail avant envoi ; garde aussi l'approbation manuelle de cet outil activée dans les réglages du connecteur.

## Local

```bash
cp .env.example .env.local   # remplir
npm install
npm run dev
# http://localhost:3000/api/mcp/<MCP_SECRET>
```

Serveurs prédéfinis : Infomaniak `mail.infomaniak.com`, Gmail `imap.gmail.com` / `smtp.gmail.com` — IMAP 993 SSL, SMTP 465 SSL.
