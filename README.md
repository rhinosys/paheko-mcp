# paheko-mcp

Serveur [MCP](https://modelcontextprotocol.io) qui permet à Claude (Claude Desktop, Claude Code…) d'utiliser
l'[API REST de Paheko](https://paheko.cloud/api), le logiciel libre de gestion d'association :
membres, activités et cotisations, comptabilité, requêtes SQL.

## Ce que Claude peut faire avec

| Domaine | Outils |
|---|---|
| Lecture libre | `paheko_sql` (requêtes SELECT), `paheko_schema` (tables de la base) |
| Membres | `paheko_member_fields`, `paheko_member_categories`, `paheko_category_members`, `paheko_search_members`, `paheko_get_member`, `paheko_create_member`, `paheko_update_member`, `paheko_delete_member`, `paheko_import_members` (prévisualisation puis import) |
| Activités / cotisations | `paheko_list_services`, `paheko_list_subscriptions`, `paheko_subscribe_member`, `paheko_import_subscriptions` |
| Comptabilité | `paheko_accounting_years`, `paheko_accounting_charts`, `paheko_accounting_accounts`, `paheko_accounting_journal`, `paheko_account_journal` (grand livre d'un compte), `paheko_account_balances` (balance, éventuellement à une date), `paheko_accounting_export`, `paheko_get_transaction`, `paheko_create_transaction`, `paheko_update_transaction`, `paheko_set_transaction_links` |
| Sauvegarde | `paheko_download_backup` (base SQLite ou ZIP des fichiers) |
| Extension HelloAsso (lecture) | `paheko_helloasso_status` (état, connexion, ce qui manque), `paheko_helloasso_campaigns` (configuration des campagnes et des tarifs), `paheko_helloasso_orders` (commandes payées / pas encore synchronisées), `paheko_helloasso_payouts` (versements HelloAsso et leur ventilation par campagne/tarif), `paheko_helloasso_payouts_check` (rapprochement virements bancaires ↔ versements HelloAsso, solde du compte HelloAsso) |

Exemples de demandes :

- « Quels lots n'ont pas encore payé la cotisation 2026-2027 ? »
- « Quel est le solde du compte 512C au 30/11/2026 ? »
- « Enregistre une recette de 40 € le 02/11/2026 au compte 756, cotisation du lot L30, et lie-la au membre. »
- « Mets à jour la voie du lot R12 : allée du Levant. »
- « Prévisualise l'import de ce CSV de membres. »
- « Quelles campagnes HelloAsso ne sont pas encore configurées ? »
- « Ventile le virement HelloAsso du 27/11/2026 par campagne. »

### Extension HelloAsso

L'extension HelloAsso de Paheko n'a pas d'API : ces outils lisent ses tables (`plugin_helloasso_*`) via `/api/sql`,
en lecture seule. Ils ne renvoient jamais les jetons de connexion à HelloAsso. La configuration des campagnes
et la synchronisation des commandes restent à faire dans l'interface de Paheko (Extensions → HelloAsso).

## 1. Créer un identifiant API dans Paheko

Dans Paheko : **Configuration → Fonctions avancées → Accès à l'API**, créer un identifiant.

- « Lecture seule » suffit pour consulter ;
- « Lecture et écriture » pour créer/modifier des membres ou des écritures ;
- « Administration » est nécessaire pour l'import de membres et la suppression de membres.

Notez l'identifiant et le mot de passe : le mot de passe n'est affiché qu'une fois.

## 2. Installer

Prérequis : [Node.js](https://nodejs.org) 18 ou plus récent.

```bash
git clone https://github.com/rhinosys/paheko-mcp.git
cd paheko-mcp
npm install
npm run build
```

Le serveur est alors dans `dist/index.js`. Notez son chemin complet (commande `pwd` dans le dossier).

## 3. Configuration

Le serveur lit ces variables d'environnement :

| Variable | Obligatoire | Exemple |
|---|---|---|
| `PAHEKO_URL` | oui | `https://monasso.paheko.cloud` (avec ou sans `/api`) |
| `PAHEKO_USER` | oui | `claude_nico` |
| `PAHEKO_PASSWORD` | oui | mot de passe de l'identifiant API |
| `PAHEKO_READONLY` | non | `1` pour ne proposer que les outils de lecture |
| `PAHEKO_NAME_FIELD` | non | nom unique du champ « nom » de la fiche membre (défaut `nom`) |

⚠️ Ne mettez jamais le mot de passe dans un fichier versionné (dépôt Git).

### Claude Desktop

Ouvrir **Réglages → Développeur → Modifier la configuration** (fichier
`~/Library/Application Support/Claude/claude_desktop_config.json` sur Mac,
`%APPDATA%\Claude\claude_desktop_config.json` sur Windows) et ajouter :

```json
{
  "mcpServers": {
    "paheko": {
      "command": "node",
      "args": ["/chemin/complet/vers/paheko-mcp/dist/index.js"],
      "env": {
        "PAHEKO_URL": "https://monasso.paheko.cloud",
        "PAHEKO_USER": "claude_nico",
        "PAHEKO_PASSWORD": "votre-mot-de-passe"
      }
    }
  }
}
```

Puis quitter et relancer Claude Desktop. Les outils « paheko » apparaissent dans le menu des connecteurs.

### Claude Code

```bash
claude mcp add paheko \
  --scope user \
  -e PAHEKO_URL=https://monasso.paheko.cloud \
  -e PAHEKO_USER=claude_nico \
  -e PAHEKO_PASSWORD='votre-mot-de-passe' \
  -- node /chemin/complet/vers/paheko-mcp/dist/index.js
```

Vérifier avec `claude mcp list`, ou `/mcp` dans une session.

### Tester à la main

```bash
PAHEKO_URL=https://monasso.paheko.cloud PAHEKO_USER=claude_nico PAHEKO_PASSWORD='…' \
  npx @modelcontextprotocol/inspector node dist/index.js
```

## Bon à savoir

- Dans la base Paheko, les montants sont stockés **en centimes** (`4000` = 40,00 €). Les outils dédiés
  (`paheko_account_balances`, `paheko_list_services`, `paheko_list_subscriptions`) renvoient des euros ;
  avec `paheko_sql`, penser à diviser par 100.
- `paheko_sql` n'accepte que des `SELECT` (Paheko refuse les écritures en SQL) et limite à 1000 lignes.
- `paheko_import_members` fait une **prévisualisation** par défaut ; il faut `apply=true` pour importer.
- `paheko_import_subscriptions` n'a pas de prévisualisation côté Paheko : vérifiez le fichier avant.
- `year: "current"` désigne l'exercice ouvert en cours.
- Les champs `password`, `otp_secret`, `pgp_key` des membres ne sont jamais renvoyés à Claude.
- L'API de Paheko ne permet pas de modifier la catégorie ni le mot de passe d'un membre,
  ni les membres ayant accès à la configuration.

## Développement

```bash
npm run dev      # compilation continue
npm run build
```

Code : `src/client.ts` (client HTTP, authentification Basic) et `src/index.ts` (outils MCP).

Licence Apache 2.0 (voir `LICENSE`).
