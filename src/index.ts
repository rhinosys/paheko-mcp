#!/usr/bin/env node
/**
 * Serveur MCP pour Paheko (https://paheko.cloud).
 *
 * Variables d'environnement :
 *   PAHEKO_URL       ex. https://monasso.paheko.cloud  (avec ou sans /api)
 *   PAHEKO_USER      identifiant API (Configuration > Fonctions avancées > API)
 *   PAHEKO_PASSWORD  mot de passe de l'identifiant API
 *   PAHEKO_READONLY  "1" pour n'exposer que les outils de lecture (optionnel)
 *   PAHEKO_NAME_FIELD nom unique du champ « nom » de la fiche membre (défaut : nom)
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { writeFile, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { homedir } from "node:os";
import { PahekoClient, PahekoError } from "./client.js";
import { registerHelloAssoTools } from "./helloasso.js";

const URL_ = process.env.PAHEKO_URL;
const USER = process.env.PAHEKO_USER;
const PASSWORD = process.env.PAHEKO_PASSWORD;
const READONLY = /^(1|true|yes|oui)$/i.test(process.env.PAHEKO_READONLY ?? "");
const NAME_FIELD = (process.env.PAHEKO_NAME_FIELD ?? "nom").replace(/[^a-zA-Z0-9_]/g, "");

if (!URL_ || !USER || !PASSWORD) {
  console.error("paheko-mcp : définir PAHEKO_URL, PAHEKO_USER et PAHEKO_PASSWORD.");
  process.exit(1);
}

const paheko = new PahekoClient({ url: URL_, user: USER, password: PASSWORD });

/** Colonnes jamais renvoyées au modèle. */
const SENSITIVE = new Set(["password", "otp_secret", "otp_recovery_codes", "pgp_key"]);
const MAX_CHARS = 120_000;

function strip<T>(v: T): T {
  if (Array.isArray(v)) return v.map(strip) as T;
  if (v && typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) if (!SENSITIVE.has(k)) o[k] = strip(val);
    return o as T;
  }
  return v;
}

function ok(data: unknown) {
  let text = typeof data === "string" ? data : JSON.stringify(strip(data), null, 2);
  if (text.length > MAX_CHARS) {
    text =
      text.slice(0, MAX_CHARS) +
      `\n… [tronqué : ${text.length} caractères au total. Affinez la requête (LIMIT, filtres).]`;
  }
  return { content: [{ type: "text" as const, text }] };
}

function fail(e: unknown) {
  const msg = e instanceof PahekoError ? e.message : e instanceof Error ? e.message : String(e);
  return { content: [{ type: "text" as const, text: `Erreur : ${msg}` }], isError: true };
}

type Handler<A> = (args: A) => Promise<unknown>;
function wrap<A>(fn: Handler<A>) {
  return async (args: A) => {
    try {
      return ok(await fn(args));
    } catch (e) {
      return fail(e);
    }
  };
}

const q = (s: string) => `'${s.replace(/'/g, "''")}'`;

function expandPath(p: string): string {
  return resolve(p.startsWith("~") ? homedir() + p.slice(1) : p);
}

async function readCsvArg(csv?: string, path?: string): Promise<string> {
  if (csv && path) throw new Error("Donner soit `csv`, soit `file_path`, pas les deux.");
  if (path) return readFile(expandPath(path), "utf8");
  if (csv) return csv;
  throw new Error("Il faut fournir `csv` (contenu) ou `file_path` (chemin local).");
}

/** Résout "current" ou un ID d'exercice. */
async function resolveYear(year: string | number | undefined): Promise<number> {
  if (year !== undefined && year !== "current" && year !== "") {
    const n = Number(year);
    if (!Number.isInteger(n)) throw new Error(`Exercice invalide : ${year}`);
    return n;
  }
  const years = (await paheko.call("GET", "accounting/years")) as Array<Record<string, unknown>>;
  const open = years.filter((y) => !Number(y.closed ?? 0) && (y.status === undefined || y.status === 0 || y.status === "open"));
  const list = open.length ? open : years;
  if (!list.length) throw new Error("Aucun exercice comptable trouvé.");
  const today = new Date().toISOString().slice(0, 10);
  const inRange = list.find((y) => String(y.start_date) <= today && today <= String(y.end_date));
  if (inRange) return Number(inRange.id);
  list.sort(
    (a, b) =>
      Math.abs(Date.parse(String(a.end_date)) - Date.now()) - Math.abs(Date.parse(String(b.end_date)) - Date.now()),
  );
  return Number(list[0].id);
}

const server = new McpServer(
  { name: "paheko-mcp", version: "0.1.0" },
  {
    instructions: [
      "Outils pour l'API REST de Paheko (gestion d'association : membres, activités/cotisations, comptabilité).",
      "Pour toute question non couverte par un outil dédié, utiliser paheko_sql (SELECT seulement) après avoir regardé paheko_schema.",
      "Dans la base, les montants (acc_transactions_lines.debit/credit, services_fees.amount, services_users.expected_amount) sont en CENTIMES.",
      "Pour les imports, toujours lancer d'abord la prévisualisation (apply=false) et montrer le résultat avant d'appliquer.",
      "Avant toute écriture (création/modification/suppression), récapituler à l'utilisateur ce qui va être fait.",
    ].join("\n"),
  },
);

const RO = { readOnlyHint: true, openWorldHint: true } as const;
const RW = { readOnlyHint: false, destructiveHint: false, openWorldHint: true } as const;
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, openWorldHint: true } as const;

const yearArg = z
  .union([z.number().int(), z.literal("current")])
  .optional()
  .describe("ID de l'exercice, ou \"current\" (défaut) pour l'exercice ouvert en cours");

/* ------------------------------------------------------------------ */
/* Lecture : SQL et schéma                                             */
/* ------------------------------------------------------------------ */

server.registerTool(
  "paheko_sql",
  {
    title: "Requête SQL (lecture)",
    description:
      "Exécute une requête SQL SELECT sur la base SQLite de Paheko (lecture seule ; limite automatique de 1000 lignes si pas de LIMIT). " +
      "Tables utiles : users, users_categories, config_users_fields, services, services_fees, services_users, " +
      "acc_years, acc_accounts, acc_charts, acc_transactions, acc_transactions_lines, acc_projects. Montants en centimes.",
    inputSchema: { sql: z.string().describe("Requête SELECT") },
    annotations: RO,
  },
  wrap(async ({ sql }: { sql: string }) => paheko.sql(sql)),
);

server.registerTool(
  "paheko_schema",
  {
    title: "Schéma de la base",
    description:
      "Liste les tables et vues de la base Paheko avec leur définition SQL (CREATE TABLE). Optionnellement filtrées par un motif.",
    inputSchema: { like: z.string().optional().describe("Filtre sur le nom, ex. 'acc_%' ou 'services%'") },
    annotations: RO,
  },
  wrap(async ({ like }: { like?: string }) =>
    paheko.sql(
      `SELECT type, name, sql FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%'` +
        (like ? ` AND name LIKE ${q(like)}` : "") +
        ` ORDER BY name`,
    ),
  ),
);

/* ------------------------------------------------------------------ */
/* Membres                                                             */
/* ------------------------------------------------------------------ */

server.registerTool(
  "paheko_member_fields",
  {
    title: "Champs de la fiche membre",
    description:
      "Liste les champs de la fiche membre (nom unique, libellé, type). Le nom unique est celui à utiliser pour créer/modifier/importer/filtrer.",
    inputSchema: {},
    annotations: RO,
  },
  wrap(async () => paheko.sql(`SELECT * FROM config_users_fields ORDER BY sort_order`)),
);

server.registerTool(
  "paheko_member_categories",
  {
    title: "Catégories de membres",
    description: "Liste les catégories de membres avec leur nombre de membres.",
    inputSchema: {},
    annotations: RO,
  },
  wrap(async () => paheko.call("GET", "user/categories")),
);

server.registerTool(
  "paheko_category_members",
  {
    title: "Membres d'une catégorie",
    description: "Exporte (JSON) la liste des membres d'une catégorie.",
    inputSchema: { id_category: z.number().int() },
    annotations: RO,
  },
  wrap(async ({ id_category }: { id_category: number }) => paheko.call("GET", `user/category/${id_category}.json`)),
);

let userColumns: string[] | null = null;
async function getUserColumns(): Promise<string[]> {
  if (userColumns) return userColumns;
  let names: string[] = [];
  try {
    const rows = await paheko.sql(`SELECT name FROM config_users_fields`);
    names = rows.map((r) => r.name).filter((n): n is string => typeof n === "string");
  } catch {
    /* table absente : repli ci-dessous */
  }
  if (!names.length) names = Object.keys((await paheko.sql(`SELECT * FROM users LIMIT 1`))[0] ?? { numero: 1, nom: 1 });
  userColumns = names.filter((n) => /^[a-zA-Z0-9_]+$/.test(n) && !SENSITIVE.has(n));
  return userColumns;
}

server.registerTool(
  "paheko_search_members",
  {
    title: "Rechercher des membres",
    description:
      "Recherche des membres par texte (dans tous les champs de la fiche, ou dans un champ précis) et/ou par catégorie. " +
      "Sans texte, liste les membres. Renvoie les fiches complètes (sans mot de passe).",
    inputSchema: {
      text: z.string().optional().describe("Texte à chercher (insensible à la casse, recherche partielle)"),
      field: z.string().optional().describe("Nom unique d'un champ pour limiter la recherche (ex. 'nom', 'voie')"),
      id_category: z.number().int().optional(),
      limit: z.number().int().min(1).max(1000).optional().describe("Défaut 100"),
    },
    annotations: RO,
  },
  wrap(async (a: { text?: string; field?: string; id_category?: number; limit?: number }) => {
    const where: string[] = [];
    if (a.text) {
      const cols = a.field ? [a.field.replace(/[^a-zA-Z0-9_]/g, "")] : await getUserColumns();
      const like = q(`%${a.text}%`);
      where.push("(" + cols.map((c) => `CAST(u.${c} AS TEXT) LIKE ${like}`).join(" OR ") + ")");
    }
    if (a.id_category !== undefined) where.push(`u.id_category = ${Number(a.id_category)}`);
    return paheko.sql(
      `SELECT u.* FROM users u` +
        (where.length ? ` WHERE ${where.join(" AND ")}` : "") +
        ` ORDER BY u.numero LIMIT ${a.limit ?? 100}`,
    );
  }),
);

server.registerTool(
  "paheko_get_member",
  {
    title: "Fiche d'un membre",
    description: "Renvoie la fiche d'un membre par son ID unique (≠ numéro de membre ; voir paheko_search_members).",
    inputSchema: { id: z.number().int().describe("ID unique du membre") },
    annotations: RO,
  },
  wrap(async ({ id }: { id: number }) => paheko.call("GET", `user/${id}`)),
);

/* ------------------------------------------------------------------ */
/* Activités & cotisations                                             */
/* ------------------------------------------------------------------ */

server.registerTool(
  "paheko_list_services",
  {
    title: "Activités et tarifs",
    description: "Liste les activités (cotisations) et leurs tarifs, avec le nombre d'inscrits. Montants en euros.",
    inputSchema: {},
    annotations: RO,
  },
  wrap(async () =>
    paheko.sql(`SELECT s.id AS id_service, s.label AS activite, s.duration, s.start_date, s.end_date,
        f.id AS id_fee, f.label AS tarif, f.amount / 100.0 AS montant, f.formula, f.id_account, f.id_year,
        (SELECT COUNT(*) FROM services_users su WHERE su.id_service = s.id AND (f.id IS NULL OR su.id_fee = f.id)) AS inscrits
      FROM services s LEFT JOIN services_fees f ON f.id_service = s.id
      ORDER BY s.label, f.label`),
  ),
);

server.registerTool(
  "paheko_list_subscriptions",
  {
    title: "Inscriptions aux activités",
    description:
      "Liste les inscriptions des membres aux activités (qui a payé, montant attendu, dates). Filtres facultatifs. Montants en euros.",
    inputSchema: {
      id_service: z.number().int().optional(),
      id_fee: z.number().int().optional(),
      id_user: z.number().int().optional(),
      paid: z.boolean().optional().describe("true = réglées, false = non réglées"),
      limit: z.number().int().min(1).max(1000).optional().describe("Défaut 500"),
    },
    annotations: RO,
  },
  wrap(async (a: { id_service?: number; id_fee?: number; id_user?: number; paid?: boolean; limit?: number }) => {
    const where: string[] = [];
    if (a.id_service !== undefined) where.push(`su.id_service = ${Number(a.id_service)}`);
    if (a.id_fee !== undefined) where.push(`su.id_fee = ${Number(a.id_fee)}`);
    if (a.id_user !== undefined) where.push(`su.id_user = ${Number(a.id_user)}`);
    if (a.paid !== undefined) where.push(`su.paid = ${a.paid ? 1 : 0}`);
    const build = (withName: boolean) =>
      `SELECT su.id AS id_subscription, su.id_user, u.numero${withName ? `, u.${NAME_FIELD} AS nom` : ""},
          s.label AS activite, f.label AS tarif, su.date, su.expiry_date, su.paid,
          su.expected_amount / 100.0 AS montant_attendu
        FROM services_users su
        JOIN users u ON u.id = su.id_user
        JOIN services s ON s.id = su.id_service
        LEFT JOIN services_fees f ON f.id = su.id_fee` +
      (where.length ? ` WHERE ${where.join(" AND ")}` : "") +
      ` ORDER BY u.numero LIMIT ${a.limit ?? 500}`;
    try {
      return await paheko.sql(build(true));
    } catch {
      return paheko.sql(build(false));
    }
  }),
);

/* ------------------------------------------------------------------ */
/* Comptabilité (lecture)                                              */
/* ------------------------------------------------------------------ */

server.registerTool(
  "paheko_accounting_years",
  {
    title: "Exercices comptables",
    description: "Liste les exercices comptables (id, libellé, dates, plan comptable id_chart, clôturé ou non).",
    inputSchema: {},
    annotations: RO,
  },
  wrap(async () => paheko.call("GET", "accounting/years")),
);

server.registerTool(
  "paheko_accounting_charts",
  {
    title: "Plans comptables",
    description: "Liste les plans comptables.",
    inputSchema: {},
    annotations: RO,
  },
  wrap(async () => paheko.call("GET", "accounting/charts")),
);

server.registerTool(
  "paheko_accounting_accounts",
  {
    title: "Comptes du plan comptable",
    description:
      "Liste les comptes d'un plan comptable. Sans id_chart, utilise le plan de l'exercice en cours. Filtre optionnel sur le code ou le libellé.",
    inputSchema: {
      id_chart: z.number().int().optional(),
      search: z.string().optional().describe("Filtre texte sur code ou libellé, ex. '512' ou 'banque'"),
    },
    annotations: RO,
  },
  wrap(async ({ id_chart, search }: { id_chart?: number; search?: string }) => {
    let chart = id_chart;
    if (chart === undefined) {
      const yid = await resolveYear("current");
      const years = (await paheko.call("GET", "accounting/years")) as Array<Record<string, unknown>>;
      chart = Number(years.find((y) => Number(y.id) === yid)?.id_chart);
    }
    let accounts = (await paheko.call("GET", `accounting/charts/${chart}/accounts`)) as Array<Record<string, unknown>>;
    if (search && Array.isArray(accounts)) {
      const s = search.toLowerCase();
      accounts = accounts.filter(
        (a) => String(a.code ?? "").toLowerCase().includes(s) || String(a.label ?? "").toLowerCase().includes(s),
      );
    }
    return accounts;
  }),
);

server.registerTool(
  "paheko_accounting_journal",
  {
    title: "Journal général",
    description: "Renvoie le journal général des écritures d'un exercice.",
    inputSchema: { year: yearArg },
    annotations: RO,
  },
  wrap(async ({ year }: { year?: number | "current" }) =>
    paheko.call("GET", `accounting/years/${year ?? "current"}/journal`),
  ),
);

server.registerTool(
  "paheko_account_journal",
  {
    title: "Grand livre d'un compte",
    description: "Renvoie les écritures d'un compte (ex. 512A pour la banque) sur un exercice.",
    inputSchema: {
      code: z.string().describe("Numéro du compte, ex. '512A', '756'"),
      year: yearArg,
    },
    annotations: RO,
  },
  wrap(async ({ code, year }: { code: string; year?: number | "current" }) =>
    paheko.call("GET", `accounting/years/${year ?? "current"}/account/journal`, { query: { code } }),
  ),
);

server.registerTool(
  "paheko_account_balances",
  {
    title: "Balance des comptes",
    description:
      "Balance de l'exercice : total débit, total crédit et solde (débit − crédit) par compte, en euros. Possibilité d'arrêter à une date.",
    inputSchema: {
      year: yearArg,
      until: z.string().optional().describe("Date de fin incluse, AAAA-MM-JJ (ex. date d'un relevé bancaire)"),
      code_prefix: z.string().optional().describe("Ne garder que les comptes commençant par ce préfixe, ex. '5' ou '512'"),
    },
    annotations: RO,
  },
  wrap(async ({ year, until, code_prefix }: { year?: number | "current"; until?: string; code_prefix?: string }) => {
    const yid = await resolveYear(year);
    if (until && !/^\d{4}-\d{2}-\d{2}$/.test(until)) throw new Error("`until` doit être au format AAAA-MM-JJ");
    return paheko.sql(`SELECT a.code, a.label,
        SUM(l.debit) / 100.0 AS debit, SUM(l.credit) / 100.0 AS credit,
        (SUM(l.debit) - SUM(l.credit)) / 100.0 AS solde
      FROM acc_transactions_lines l
      JOIN acc_transactions t ON t.id = l.id_transaction
      JOIN acc_accounts a ON a.id = l.id_account
      WHERE t.id_year = ${yid}` +
      (until ? ` AND t.date <= ${q(until)}` : "") +
      (code_prefix ? ` AND a.code LIKE ${q(code_prefix + "%")}` : "") +
      ` GROUP BY a.id ORDER BY a.code`);
  }),
);

server.registerTool(
  "paheko_accounting_export",
  {
    title: "Export d'un exercice",
    description:
      "Exporte un exercice. En JSON, le contenu est renvoyé directement ; en CSV/ODS/XLSX, le fichier est enregistré sur le disque local (save_path).",
    inputSchema: {
      year: yearArg,
      format: z.enum(["full", "grouped", "simple", "fec"]).optional().describe("Défaut : full"),
      extension: z.enum(["json", "csv", "ods", "xlsx"]).optional().describe("Défaut : json"),
      save_path: z.string().optional().describe("Chemin local où enregistrer le fichier (obligatoire hors JSON)"),
    },
    annotations: RO,
  },
  wrap(
    async (a: { year?: number | "current"; format?: string; extension?: string; save_path?: string }) => {
      const path = `accounting/years/${a.year ?? "current"}/export/${a.format ?? "full"}.${a.extension ?? "json"}`;
      if ((a.extension ?? "json") === "json" && !a.save_path) return paheko.call("GET", path);
      if (!a.save_path) throw new Error("save_path est obligatoire pour ce format.");
      const data = await paheko.download(path);
      const dest = expandPath(a.save_path);
      await writeFile(dest, data);
      return `Fichier enregistré : ${dest} (${data.length} octets)`;
    },
  ),
);

server.registerTool(
  "paheko_get_transaction",
  {
    title: "Détail d'une écriture",
    description:
      "Renvoie le détail d'une écriture comptable, avec en option les membres, inscriptions et écritures qui y sont liés.",
    inputSchema: {
      id: z.number().int(),
      with_links: z.boolean().optional().describe("Inclure membres / inscriptions / écritures liés (défaut false)"),
    },
    annotations: RO,
  },
  wrap(async ({ id, with_links }: { id: number; with_links?: boolean }) => {
    const tx = await paheko.call("GET", `accounting/transaction/${id}`);
    if (!with_links) return tx;
    const [users, subscriptions, transactions] = await Promise.all(
      ["users", "subscriptions", "transactions"].map((k) =>
        paheko.call("GET", `accounting/transaction/${id}/${k}`).catch((e) => `indisponible : ${e.message}`),
      ),
    );
    return { transaction: tx, linked_users: users, linked_subscriptions: subscriptions, linked_transactions: transactions };
  }),
);

server.registerTool(
  "paheko_download_backup",
  {
    title: "Sauvegarde complète",
    description:
      "Télécharge la base SQLite complète (ou le ZIP de tous les fichiers) et l'enregistre sur le disque local. " +
      "Contient TOUTES les données de l'association : à conserver en lieu sûr.",
    inputSchema: {
      save_path: z.string().describe("Chemin local, ex. ~/Documents/paheko-2026-12-11.sqlite"),
      files: z.boolean().optional().describe("true = ZIP des documents/fichiers au lieu de la base"),
    },
    annotations: RO,
  },
  wrap(async ({ save_path, files }: { save_path: string; files?: boolean }) => {
    const data = await paheko.download(files ? "download/files" : "download");
    const dest = expandPath(save_path);
    await writeFile(dest, data);
    return `Sauvegarde enregistrée : ${dest} (${data.length} octets)`;
  }),
);

/* ------------------------------------------------------------------ */
/* Extension HelloAsso (lecture)                                       */
/* ------------------------------------------------------------------ */

registerHelloAssoTools(server, paheko, wrap);

/* ------------------------------------------------------------------ */
/* Écriture                                                            */
/* ------------------------------------------------------------------ */

if (!READONLY) {
  const fieldsArg = z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
    .describe("Champs de la fiche membre par nom unique (voir paheko_member_fields), ex. {\"nom\": \"…\", \"voie\": \"…\"}");

  server.registerTool(
    "paheko_create_member",
    {
      title: "Créer un membre",
      description:
        "Crée un membre. Erreur 409 si un membre du même nom existe déjà (sauf force_duplicate). Renvoie la fiche créée.",
      inputSchema: {
        fields: fieldsArg,
        id_category: z.number().int().optional().describe("Catégorie (défaut : catégorie par défaut)"),
        force_duplicate: z.boolean().optional(),
      },
      annotations: RW,
    },
    wrap(async (a: { fields: Record<string, unknown>; id_category?: number; force_duplicate?: boolean }) =>
      paheko.call("POST", "user/new", {
        json: {
          ...a.fields,
          ...(a.id_category !== undefined ? { id_category: a.id_category } : {}),
          ...(a.force_duplicate ? { force_duplicate: 1 } : {}),
        },
      }),
    ),
  );

  server.registerTool(
    "paheko_update_member",
    {
      title: "Modifier un membre",
      description:
        "Modifie les champs de la fiche d'un membre (par ID unique). La catégorie et le mot de passe ne sont pas modifiables via l'API.",
      inputSchema: { id: z.number().int(), fields: fieldsArg },
      annotations: RW,
    },
    wrap(async ({ id, fields }: { id: number; fields: Record<string, unknown> }) =>
      paheko.call("POST", `user/${id}`, { json: fields }),
    ),
  );

  server.registerTool(
    "paheko_delete_member",
    {
      title: "Supprimer un membre",
      description: "Supprime définitivement un membre (par ID unique). Irréversible : demander confirmation avant.",
      inputSchema: { id: z.number().int() },
      annotations: DESTRUCTIVE,
    },
    wrap(async ({ id }: { id: number }) => paheko.call("DELETE", `user/${id}`)),
  );

  server.registerTool(
    "paheko_subscribe_member",
    {
      title: "Inscrire un membre à une activité",
      description: "Inscrit un membre à une activité (cotisation), avec tarif, statut payé et montant attendu optionnels.",
      inputSchema: {
        id_user: z.number().int().describe("ID unique du membre"),
        id_service: z.number().int(),
        id_fee: z.number().int().optional(),
        paid: z.boolean().optional(),
        date: z.string().optional().describe("Date d'inscription (AAAA-MM-JJ ou JJ/MM/AAAA)"),
        expiry_date: z.string().optional(),
        expected_amount: z.string().optional().describe("Montant attendu en euros, ex. '40' ou '42,99'"),
      },
      annotations: RW,
    },
    wrap(async ({ id_user, ...rest }: { id_user: number } & Record<string, unknown>) => {
      const body: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rest)) if (v !== undefined) body[k] = typeof v === "boolean" ? (v ? 1 : 0) : v;
      return paheko.call("POST", `user/${id_user}/subscribe`, { json: body });
    }),
  );

  server.registerTool(
    "paheko_import_members",
    {
      title: "Importer des membres (CSV)",
      description:
        "Importe/modifie des membres depuis un CSV (1re ligne = noms des champs ou leurs noms uniques). " +
        "Par défaut fait une PRÉVISUALISATION (créés / modifiés / inchangés / erreurs) sans rien enregistrer ; apply=true pour importer. " +
        "Nécessite un identifiant API avec droit Administration.",
    inputSchema: {
        csv: z.string().optional().describe("Contenu CSV"),
        file_path: z.string().optional().describe("Ou chemin d'un fichier CSV local"),
        mode: z.enum(["auto", "create", "update"]).optional().describe("auto (défaut) : met à jour si le numéro existe, sinon crée"),
        skip_lines: z.number().int().optional().describe("Lignes à ignorer (défaut 1 = l'en-tête)"),
        columns: z.array(z.string()).optional().describe("Correspondance des colonnes : nom unique du champ pour chaque colonne, dans l'ordre"),
        apply: z.boolean().optional().describe("false (défaut) = prévisualisation ; true = import réel"),
      },
      annotations: DESTRUCTIVE,
    },
    wrap(
      async (a: { csv?: string; file_path?: string; mode?: string; skip_lines?: number; columns?: string[]; apply?: boolean }) => {
        const body = await readCsvArg(a.csv, a.file_path);
        const query: Record<string, string | number | undefined> = { mode: a.mode, skip_lines: a.skip_lines };
        a.columns?.forEach((c, i) => (query[`column[${i}]`] = c));
        const res = await paheko.call("PUT", a.apply ? "user/import" : "user/import/preview", {
          query,
          body,
          contentType: "text/csv; charset=utf-8",
        });
        return a.apply ? { imported: true, result: res } : { preview: true, result: res };
      },
    ),
  );

  server.registerTool(
    "paheko_import_subscriptions",
    {
      title: "Importer des inscriptions (CSV)",
      description:
        "Importe des inscriptions aux activités depuis un CSV. Colonnes : \"Numéro de membre\"**, \"Activité\"**, \"Tarif\", " +
        "\"Date d'inscription\"**, \"Date d'expiration\", \"Montant à régler\", \"Payé ?\" (** = obligatoires). " +
        "Les activités et tarifs doivent déjà exister. Pas de prévisualisation : vérifier le fichier avant.",
      inputSchema: {
        csv: z.string().optional(),
        file_path: z.string().optional(),
      },
      annotations: DESTRUCTIVE,
    },
    wrap(async (a: { csv?: string; file_path?: string }) =>
      paheko.call("PUT", "services/subscriptions/import", {
        body: await readCsvArg(a.csv, a.file_path),
        contentType: "text/csv; charset=utf-8",
      }),
    ),
  );

  const txShape = {
    id_year: z.number().int().optional().describe("ID de l'exercice (défaut : exercice en cours)"),
    label: z.string().describe("Libellé"),
    date: z.string().describe("Date (AAAA-MM-JJ ou JJ/MM/AAAA)"),
    type: z
      .enum(["EXPENSE", "REVENUE", "TRANSFER", "DEBT", "CREDIT", "ADVANCED"])
      .describe("EXPENSE dépense, REVENUE recette, TRANSFER virement, DEBT dette, CREDIT créance, ADVANCED multi-lignes"),
    amount: z.string().optional().describe("Écriture simplifiée : montant en euros, ex. '40' ou '10,42'"),
    debit: z.string().optional().describe("Écriture simplifiée : numéro du compte débité (ex. '512A' pour une recette)"),
    credit: z.string().optional().describe("Écriture simplifiée : numéro du compte crédité (ex. '756' pour une cotisation)"),
    lines: z
      .array(
        z.object({
          account: z.string().optional().describe("Numéro du compte"),
          id_account: z.number().int().optional(),
          debit: z.string().optional().describe("Montant au débit en euros"),
          credit: z.string().optional().describe("Montant au crédit en euros"),
          label: z.string().optional(),
          reference: z.string().optional(),
          id_project: z.number().int().optional(),
        }),
      )
      .optional()
      .describe("Écriture ADVANCED : lignes (total débits = total crédits)"),
    reference: z.string().optional().describe("Numéro de pièce comptable"),
    notes: z.string().optional(),
    payment_reference: z.string().optional(),
    id_project: z.number().int().optional(),
    linked_users: z.array(z.number().int()).optional().describe("IDs des membres à lier"),
    linked_subscriptions: z.array(z.number().int()).optional().describe("IDs des inscriptions à lier"),
    linked_transactions: z.array(z.number().int()).optional().describe("IDs des écritures à lier"),
  };
  type TxArgs = { [K in keyof typeof txShape]?: unknown } & { id_year?: number };

  const clean = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

  server.registerTool(
    "paheko_create_transaction",
    {
      title: "Créer une écriture comptable",
      description:
        "Crée une écriture. Simplifiée (EXPENSE/REVENUE/TRANSFER/DEBT/CREDIT) : amount + debit + credit. " +
        "Multi-lignes : type ADVANCED + lines. Ex. cotisation encaissée : REVENUE, amount '40', debit '512A', credit '756'.",
      inputSchema: txShape,
      annotations: RW,
    },
    wrap(async (a: TxArgs) => {
      const id_year = a.id_year ?? (await resolveYear("current"));
      return paheko.call("POST", "accounting/transaction", { json: clean({ ...a, id_year }) });
    }),
  );

  server.registerTool(
    "paheko_update_transaction",
    {
      title: "Modifier une écriture comptable",
      description:
        "Modifie une écriture existante (même structure que la création). Impossible sur un exercice clôturé ou une écriture verrouillée.",
      inputSchema: { id: z.number().int(), ...txShape },
      annotations: DESTRUCTIVE,
    },
    wrap(async ({ id, ...a }: TxArgs & { id: number }) => {
      const id_year = a.id_year ?? (await resolveYear("current"));
      return paheko.call("POST", `accounting/transaction/${id}`, { json: clean({ ...a, id_year }) });
    }),
  );

  server.registerTool(
    "paheko_set_transaction_links",
    {
      title: "Lier une écriture",
      description:
        "Remplace la liste des membres, inscriptions ou écritures liés à une écriture. Liste vide = supprimer tous les liens de ce type.",
      inputSchema: {
        id: z.number().int().describe("ID de l'écriture"),
        kind: z.enum(["users", "subscriptions", "transactions"]),
        ids: z.array(z.number().int()),
      },
      annotations: DESTRUCTIVE,
    },
    wrap(async ({ id, kind, ids }: { id: number; kind: string; ids: number[] }) =>
      ids.length
        ? paheko.call("POST", `accounting/transaction/${id}/${kind}`, { json: { [kind]: ids } })
        : paheko.call("DELETE", `accounting/transaction/${id}/${kind}`),
    ),
  );
}

const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`paheko-mcp connecté à ${URL_}${READONLY ? " (lecture seule)" : ""}`);
