/**
 * Outils de lecture pour l'extension HelloAsso de Paheko.
 *
 * L'extension n'a pas d'API REST : ses données sont dans les tables
 * plugin_helloasso_* de la base, lues ici en SQL (lecture seule).
 * Sa configuration (comptes, tarifs, synchronisation) ne peut se faire
 * que dans l'interface d'administration de Paheko.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { PahekoClient } from "./client.js";

type Row = Record<string, unknown>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Wrap = (fn: (args: any) => Promise<unknown>) => any;

const RO = { readOnlyHint: true, openWorldHint: true } as const;

const euros = (cents: unknown) => (cents === null || cents === undefined ? null : Number(cents) / 100);
const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
const isoDate = (s: string) => {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(s.trim());
  const d = m ? `${m[3]}-${m[2]}-${m[1]}` : s.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new Error(`Date invalide : ${s} (AAAA-MM-JJ ou JJ/MM/AAAA)`);
  return d;
};

/** Vérifie que l'extension est installée (sinon les tables n'existent pas). */
async function ensurePlugin(paheko: PahekoClient): Promise<Row> {
  const rows = await paheko.sql(
    "SELECT name, enabled, config FROM plugins WHERE name = 'helloasso'",
  );
  if (!rows.length) throw new Error("L'extension HelloAsso n'est pas installée dans ce Paheko.");
  return rows[0];
}

/** Compte de recette effectif d'un tarif : son compte, sinon celui de son tarif d'activité. */
const TIER_ACCOUNT_SQL = `COALESCE(t.account_code, (SELECT a.code FROM services_fees sf JOIN acc_accounts a ON a.id = sf.id_account WHERE sf.id = t.id_fee))`;

/** Montant payé d'une commande (paiements acceptés), en centimes. */
const PAID_SQL = `COALESCE((SELECT SUM(p.amount) FROM plugin_helloasso_payments p WHERE p.id_order = o.id AND p.state = 'Authorized'), 0)`;

export function registerHelloAssoTools(server: McpServer, paheko: PahekoClient, wrap: Wrap) {
  server.registerTool(
    "paheko_helloasso_status",
    {
      title: "HelloAsso : état de l'extension",
      description:
        "État de l'extension HelloAsso : activée, connectée, mode test, date de dernière récupération, réglages membres, " +
        "nombre de campagnes / commandes / paiements, et ce qui manque pour que la synchronisation crée écritures et inscriptions. " +
        "Les jetons et identifiants de connexion ne sont jamais renvoyés.",
      inputSchema: {},
      annotations: RO,
    },
    wrap(async () => {
      const p = await ensurePlugin(paheko);
      let cfg: Row = {};
      try {
        cfg = JSON.parse(String(p.config ?? "{}"));
      } catch {
        /* config illisible */
      }
      const [counts] = await paheko.sql(`SELECT
        (SELECT COUNT(*) FROM plugin_helloasso_forms) AS campagnes,
        (SELECT COUNT(*) FROM plugin_helloasso_forms WHERE state IN ('Public','Private')) AS campagnes_actives,
        (SELECT COUNT(*) FROM plugin_helloasso_forms WHERE state IN ('Public','Private') AND (id_year IS NULL OR payment_account_code IS NULL)) AS campagnes_actives_non_configurees,
        (SELECT COUNT(*) FROM plugin_helloasso_orders) AS commandes,
        (SELECT COUNT(*) FROM plugin_helloasso_orders WHERE id_transaction IS NOT NULL) AS commandes_avec_ecriture,
        (SELECT COUNT(*) FROM plugin_helloasso_payments) AS paiements,
        (SELECT COUNT(*) FROM plugin_helloasso_payments WHERE transfer_date IS NULL) AS paiements_non_reverses`);
      const oauth = (cfg.oauth ?? null) as Row | null;
      return {
        extension_activee: Number(p.enabled) === 1,
        connectee_a_helloasso: Boolean(oauth && oauth.refresh_token),
        mode_test: Boolean(cfg.sandbox),
        derniere_recuperation: cfg.last_sync ?? null,
        membres: {
          correspondance_par_champ_email: cfg.match_email_field ?? null,
          ordre_nom_prenom: cfg.merge_names_order ?? null,
          correspondance_champs_configuree: Boolean(cfg.fields_map),
        },
        ...counts,
        a_savoir:
          "Une campagne sans exercice ni compte de paiement ne crée ni écriture ni inscription à la synchronisation. " +
          "La configuration et la synchronisation se font dans l'interface Paheko (extension HelloAsso) : l'API ne permet pas de les modifier.",
      };
    }),
  );

  server.registerTool(
    "paheko_helloasso_campaigns",
    {
      title: "HelloAsso : campagnes et configuration",
      description:
        "Liste les campagnes HelloAsso connues de Paheko avec leur configuration comptable (exercice, compte de paiement, création du payeur), " +
        "le nombre de commandes et de commandes déjà transformées en écriture. Avec id_form : détail des tarifs et options " +
        "(compte de recette, tarif d'activité Paheko lié, création de membre).",
      inputSchema: {
        id_form: z.number().int().optional().describe("ID d'une campagne pour avoir le détail de ses tarifs"),
        active_only: z.boolean().optional().describe("Seulement les campagnes publiques ou privées (défaut false)"),
      },
      annotations: RO,
    },
    wrap(async ({ id_form, active_only }: { id_form?: number; active_only?: boolean }) => {
      await ensurePlugin(paheko);
      const where: string[] = [];
      if (id_form !== undefined) where.push(`f.id = ${Number(id_form)}`);
      if (active_only) where.push(`f.state IN ('Public','Private')`);
      const forms = await paheko.sql(`SELECT f.id, f.name AS campagne, f.type, f.state AS etat,
          f.id_year, y.label AS exercice, f.payment_account_code AS compte_paiement, f.create_payer_user AS creer_payeur,
          (SELECT COUNT(*) FROM plugin_helloasso_forms_tiers t WHERE t.id_form = f.id) AS tarifs,
          (SELECT COUNT(*) FROM plugin_helloasso_forms_tiers t WHERE t.id_form = f.id AND (t.account_code IS NOT NULL OR t.id_fee IS NOT NULL)) AS tarifs_configures,
          (SELECT COUNT(*) FROM plugin_helloasso_orders o WHERE o.id_form = f.id) AS commandes,
          (SELECT COUNT(*) FROM plugin_helloasso_orders o WHERE o.id_form = f.id AND o.id_transaction IS NOT NULL) AS commandes_avec_ecriture,
          (SELECT SUM(o.amount) FROM plugin_helloasso_orders o WHERE o.id_form = f.id) AS total_centimes
        FROM plugin_helloasso_forms f LEFT JOIN acc_years y ON y.id = f.id_year
        ${where.length ? "WHERE " + where.join(" AND ") : ""}
        ORDER BY CASE WHEN f.state IN ('Public','Private') THEN 0 ELSE 1 END, f.type, f.name`);
      const list = forms.map((f) => {
        const { total_centimes, ...rest } = f;
        const manque: string[] = [];
        if (f.id_year == null) manque.push("exercice");
        if (f.payment_account_code == null) manque.push("compte de paiement");
        if (Number(f.tarifs) > 0 && Number(f.tarifs_configures) < Number(f.tarifs)) manque.push("compte ou activité sur certains tarifs");
        return { ...rest, total_euros: euros(total_centimes), a_configurer: manque };
      });
      if (id_form === undefined) return list;
      if (!list.length) throw new Error(`Campagne ${id_form} introuvable.`);
      const tiers = await paheko.sql(`SELECT t.id, t.label AS tarif, t.type, t.amount AS montant_centimes,
          t.account_code AS compte_recette, t.id_fee, sf.label AS tarif_activite, s.label AS activite,
          ${TIER_ACCOUNT_SQL} AS compte_effectif, t.create_user AS creer_membre,
          (SELECT COUNT(*) FROM plugin_helloasso_items i WHERE i.id_tier = t.id) AS articles_vendus
        FROM plugin_helloasso_forms_tiers t
        LEFT JOIN services_fees sf ON sf.id = t.id_fee
        LEFT JOIN services s ON s.id = sf.id_service
        WHERE t.id_form = ${Number(id_form)} ORDER BY t.id`);
      const options = await paheko.sql(`SELECT o.id, o.label AS option, o.amount AS montant_centimes, o.account_code AS compte_recette
        FROM plugin_helloasso_forms_options o WHERE o.id_form = ${Number(id_form)} ORDER BY o.id`);
      return {
        campagne: list[0],
        tarifs: tiers.map(({ montant_centimes, ...t }) => ({ ...t, montant_euros: euros(montant_centimes) })),
        options: options.map(({ montant_centimes, ...o }) => ({ ...o, montant_euros: euros(montant_centimes) })),
      };
    }),
  );

  server.registerTool(
    "paheko_helloasso_orders",
    {
      title: "HelloAsso : commandes",
      description:
        "Liste les commandes HelloAsso récupérées par Paheko : date, payeur, montant, statut, membre lié, écriture créée (ou non), " +
        "et les articles (tarifs) de chaque commande. Filtres : campagne, période, commandes pas encore transformées en écriture.",
      inputSchema: {
        id_form: z.number().int().optional().describe("ID de la campagne (voir paheko_helloasso_campaigns)"),
        from: z.string().optional().describe("Date de début incluse (AAAA-MM-JJ ou JJ/MM/AAAA)"),
        to: z.string().optional().describe("Date de fin incluse"),
        unsynced_only: z.boolean().optional().describe("Seulement les commandes sans écriture comptable (défaut false)"),
        paid_only: z.boolean().optional().describe("Seulement les commandes entièrement payées (paiements « Authorized » ≥ montant)"),
        limit: z.number().int().min(1).max(1000).optional().describe("Défaut 200"),
      },
      annotations: RO,
    },
    wrap(
      async (a: { id_form?: number; from?: string; to?: string; unsynced_only?: boolean; paid_only?: boolean; limit?: number }) => {
        await ensurePlugin(paheko);
        const where: string[] = [];
        if (a.id_form !== undefined) where.push(`o.id_form = ${Number(a.id_form)}`);
        if (a.from) where.push(`o.date >= ${q(isoDate(a.from))}`);
        if (a.to) where.push(`o.date < date(${q(isoDate(a.to))}, '+1 day')`);
        if (a.unsynced_only) where.push("o.id_transaction IS NULL");
        if (a.paid_only) where.push(`${PAID_SQL} >= o.amount`);
        const orders = await paheko.sql(`SELECT o.id, substr(o.date, 1, 10) AS date, f.name AS campagne, o.person AS payeur,
            o.amount AS montant_centimes, ${PAID_SQL} AS paye_centimes, o.status AS statut, o.id_user, o.id_transaction
          FROM plugin_helloasso_orders o JOIN plugin_helloasso_forms f ON f.id = o.id_form
          ${where.length ? "WHERE " + where.join(" AND ") : ""}
          ORDER BY o.date DESC LIMIT ${Number(a.limit ?? 200)}`);
        if (!orders.length) return [];
        const ids = orders.map((o) => Number(o.id)).join(",");
        const items = await paheko.sql(`SELECT i.id_order, i.label, i.type, i.state, i.amount, i.id_user, i.id_subscription
          FROM plugin_helloasso_items i WHERE i.id_order IN (${ids}) ORDER BY i.id`);
        const byOrder = new Map<number, Row[]>();
        for (const { id_order, amount, ...i } of items) {
          const k = Number(id_order);
          if (!byOrder.has(k)) byOrder.set(k, []);
          byOrder.get(k)!.push({ ...i, montant_euros: euros(amount) });
        }
        return orders.map(({ montant_centimes, paye_centimes, ...o }) => ({
          ...o,
          montant_euros: euros(montant_centimes),
          paye_euros: euros(paye_centimes),
          entierement_payee: Number(paye_centimes) >= Number(montant_centimes),
          synchronisee: o.id_transaction != null,
          articles: byOrder.get(Number(o.id)) ?? [],
        }));
      },
    ),
  );

  server.registerTool(
    "paheko_helloasso_payouts",
    {
      title: "HelloAsso : versements vers la banque",
      description:
        "Regroupe les paiements HelloAsso par date de versement (virement HelloAsso vers le compte bancaire), pour rapprocher " +
        "chaque virement « VIR HELLOASSOPAY » du relevé. Avec transfer_date : ventilation de ce versement par campagne et tarif, " +
        "avec le compte de recette configuré (ou à défaut une suggestion selon le type de campagne), prête à servir pour une écriture.",
      inputSchema: {
        transfer_date: z.string().optional().describe("Date d'un versement (AAAA-MM-JJ ou JJ/MM/AAAA) pour en avoir le détail"),
        from: z.string().optional().describe("Sans transfer_date : versements à partir de cette date"),
        include_pending: z.boolean().optional().describe("Inclure les paiements pas encore reversés (défaut true)"),
      },
      annotations: RO,
    },
    wrap(async (a: { transfer_date?: string; from?: string; include_pending?: boolean }) => {
      await ensurePlugin(paheko);
      if (!a.transfer_date) {
        const where: string[] = [];
        if (a.from) where.push(`(p.transfer_date IS NULL OR p.transfer_date >= ${q(isoDate(a.from))})`);
        if (a.include_pending === false) where.push("p.transfer_date IS NOT NULL");
        const rows = await paheko.sql(`SELECT substr(p.transfer_date, 1, 10) AS date_versement, COUNT(*) AS paiements,
            SUM(p.amount) AS total, substr(MIN(p.date), 1, 10) AS premier_paiement, substr(MAX(p.date), 1, 10) AS dernier_paiement
          FROM plugin_helloasso_payments p
          ${where.length ? "WHERE " + where.join(" AND ") : ""}
          GROUP BY date_versement ORDER BY date_versement IS NULL DESC, date_versement DESC`);
        return rows.map(({ total, date_versement, ...r }) => ({
          date_versement: date_versement ?? "pas encore reversé",
          ...r,
          total_euros: euros(total),
        }));
      }
      const d = isoDate(a.transfer_date);
      // Part de chaque paiement par article (share_amount), à défaut le montant de l'article ou du paiement.
      const rows = await paheko.sql(`SELECT f.id AS id_form, f.name AS campagne, f.type AS type_campagne,
          COALESCE(t.label, i.label, '(sans article)') AS tarif, ${TIER_ACCOUNT_SQL} AS compte_configure,
          COUNT(DISTINCT p.id) AS paiements,
          SUM(COALESCE(pi.share_amount, i.amount, p.amount)) AS total,
          substr(MIN(p.date), 1, 10) AS premier_paiement, substr(MAX(p.date), 1, 10) AS dernier_paiement
        FROM plugin_helloasso_payments p
        JOIN plugin_helloasso_forms f ON f.id = p.id_form
        LEFT JOIN plugin_helloasso_payments_items pi ON pi.id_payment = p.id
        LEFT JOIN plugin_helloasso_items i ON i.id = pi.id_item
        LEFT JOIN plugin_helloasso_forms_tiers t ON t.id = i.id_tier
        WHERE substr(p.transfer_date, 1, 10) = ${q(d)}
        GROUP BY f.id, tarif, compte_configure ORDER BY f.type, f.name, tarif`);
      if (!rows.length) throw new Error(`Aucun versement HelloAsso à la date ${d}. Voir la liste sans transfer_date.`);
      const [tot] = await paheko.sql(`SELECT COUNT(*) AS paiements, SUM(amount) AS total
        FROM plugin_helloasso_payments WHERE substr(transfer_date, 1, 10) = ${q(d)}`);
      const suggest: Record<string, string> = {
        Membership: "756 (cotisations)",
        Donation: "754 (dons)",
        CrowdFunding: "754 (dons)",
        Shop: "707 (ventes de marchandises)",
        Event: "706 / 708 (prestations, activités annexes)",
        Checkout: "à préciser",
      };
      const lignes = rows.map(({ total, ...r }) => ({
        ...r,
        montant_euros: euros(total),
        compte_suggere: r.compte_configure ?? suggest[String(r.type_campagne)] ?? "à préciser",
      }));
      const somme = lignes.reduce((s, l) => s + Math.round(Number(l.montant_euros) * 100), 0);
      return {
        date_versement: d,
        paiements: tot.paiements,
        total_euros: euros(tot.total),
        ecart_ventilation_euros: euros(Number(tot.total) - somme),
        ventilation: lignes,
        a_savoir:
          "compte_configure vient de la configuration de l'extension ; compte_suggere n'est qu'une proposition par type de campagne, " +
          "à adapter au plan comptable (ex. 7561, 7541, 7072). Si les commandes sont aussi synchronisées par l'extension, " +
          "le versement est un simple transfert du compte HelloAsso vers la banque : ne pas ventiler en recettes une seconde fois.",
      };
    }),
  );

  server.registerTool(
    "paheko_helloasso_payouts_check",
    {
      title: "HelloAsso : contrôle des versements",
      description:
        "Rapproche, sur un exercice ou une période, les virements HelloAsso reçus sur le compte bancaire " +
        "(libellés contenant HELLOASSO ou STRIPE) avec les versements connus de l'extension (date de versement des paiements), " +
        "et donne le solde du compte d'attente HelloAsso (5120002 par défaut) avec l'écart. Lecture seule.",
      inputSchema: {
        year: z.union([z.number().int(), z.literal("current")]).optional()
          .describe("ID de l'exercice, ou \"current\" (défaut). Ignoré si from/to sont donnés."),
        from: z.string().optional().describe("Début de période (AAAA-MM-JJ ou JJ/MM/AAAA)"),
        to: z.string().optional().describe("Fin de période incluse"),
        bank_account: z.string().optional().describe("Compte bancaire qui reçoit les virements (défaut 5120001)"),
        helloasso_account: z.string().optional().describe("Compte HelloAsso (défaut 5120002)"),
        tolerance_days: z.number().int().min(0).max(15).optional()
          .describe("Écart de dates accepté entre versement HelloAsso et virement bancaire (défaut 7 jours)"),
      },
      annotations: RO,
    },
    wrap(async (a: { year?: number | "current"; from?: string; to?: string; bank_account?: string; helloasso_account?: string; tolerance_days?: number }) => {
      await ensurePlugin(paheko);
      const bank = (a.bank_account ?? "5120001").replace(/[^0-9A-Za-z]/g, "");
      const ha = (a.helloasso_account ?? "5120002").replace(/[^0-9A-Za-z]/g, "");
      const tol = a.tolerance_days ?? 7;
      let from: string, to: string, yearFilter = "";
      if (a.from || a.to) {
        from = a.from ? isoDate(a.from) : "0000-01-01";
        to = a.to ? isoDate(a.to) : "9999-12-31";
      } else {
        const years = await paheko.sql(
          a.year === undefined || a.year === "current"
            ? "SELECT id, label, start_date, end_date FROM acc_years WHERE status = 0 AND date('now') BETWEEN start_date AND end_date ORDER BY start_date DESC LIMIT 1"
            : `SELECT id, label, start_date, end_date FROM acc_years WHERE id = ${Number(a.year)}`,
        );
        if (!years.length) throw new Error("Exercice introuvable : préciser year ou from/to.");
        from = String(years[0].start_date);
        to = String(years[0].end_date);
        yearFilter = ` AND t.id_year = ${Number(years[0].id)}`;
      }
      const period = `t.date BETWEEN ${q(from)} AND ${q(to)}${yearFilter}`;
      const lineSql = (code: string, extra = "") => `SELECT t.id AS ecriture, t.date, t.label AS libelle,
          l.debit, l.credit, (SELECT GROUP_CONCAT(a2.code, ', ') FROM acc_transactions_lines l2 JOIN acc_accounts a2 ON a2.id = l2.id_account
            WHERE l2.id_transaction = t.id AND l2.id <> l.id) AS contrepartie
        FROM acc_transactions_lines l JOIN acc_transactions t ON t.id = l.id_transaction JOIN acc_accounts a ON a.id = l.id_account
        WHERE a.code = ${q(code)} AND ${period}${extra} ORDER BY t.date, t.id`;
      const [bankRows, haRows, payouts] = await Promise.all([
        paheko.sql(lineSql(bank, " AND (UPPER(t.label) LIKE '%HELLOASSO%' OR UPPER(t.label) LIKE '%STRIPE%')")),
        paheko.sql(lineSql(ha)),
        paheko.sql(`SELECT substr(transfer_date, 1, 10) AS date_versement, COUNT(*) AS paiements, SUM(amount) AS total
          FROM plugin_helloasso_payments WHERE transfer_date IS NOT NULL
            AND substr(transfer_date, 1, 10) BETWEEN date(${q(from)}, '-${tol} days') AND ${q(to)}
          GROUP BY date_versement ORDER BY date_versement`),
      ]);
      const days = (x: string, y: string) => Math.abs(Date.parse(x) - Date.parse(y)) / 86_400_000;
      const used = new Set<string>();
      const key = (p: Row) => String(p.date_versement);
      const near = (p: Row, d: unknown) => !used.has(key(p)) && days(key(p), String(d)) <= tol;
      /** Sous-ensemble (petit) de versements dont la somme vaut target. */
      const subset = (cands: Row[], target: number): Row[] | null => {
        const c = cands.slice(0, 14);
        for (let mask = 1; mask < 1 << c.length; mask++) {
          let sum = 0;
          const pick: Row[] = [];
          for (let i = 0; i < c.length; i++) if (mask & (1 << i)) { sum += Number(c[i].total); pick.push(c[i]); }
          if (sum === target) return pick;
        }
        return null;
      };
      const lines = bankRows.map((r) => ({ r, net: Number(r.debit) - Number(r.credit), match: null as Row[] | null }));
      // 1) un virement = un versement de même montant
      for (const l of lines) {
        const m = payouts.find((p) => near(p, l.r.date) && Number(p.total) === l.net);
        if (m) { used.add(key(m)); l.match = [m]; }
      }
      // 2) un virement = plusieurs versements proches
      for (const l of lines.filter((x) => !x.match)) {
        const m = subset(payouts.filter((p) => near(p, l.r.date)), l.net);
        if (m) { m.forEach((p) => used.add(key(p))); l.match = m; }
      }
      // 3) plusieurs virements du même jour = un versement
      const byDate = new Map<string, typeof lines>();
      for (const l of lines.filter((x) => !x.match)) {
        const d = String(l.r.date);
        if (!byDate.has(d)) byDate.set(d, []);
        byDate.get(d)!.push(l);
      }
      for (const [d, group] of byDate) {
        if (group.length < 2) continue;
        const sum = group.reduce((s, l) => s + l.net, 0);
        const m = payouts.find((p) => near(p, d) && Number(p.total) === sum);
        if (m) { used.add(key(m)); group.forEach((l) => (l.match = [m])); }
      }
      const virements = lines.map(({ r, net, match }) => ({
        ecriture: r.ecriture, date: r.date, libelle: r.libelle, montant_euros: euros(net), contrepartie: r.contrepartie,
        versements_helloasso: match ? match.map((p) => ({ date: p.date_versement, paiements: p.paiements, total_euros: euros(p.total) })) : null,
        a_verifier: !match ? `aucun versement HelloAsso correspondant à ±${tol} jours`
          : String(r.contrepartie ?? "").split(", ").includes(ha) ? null
          : `contrepartie ${r.contrepartie} : devrait être ${ha} si les commandes sont synchronisées`,
      }));
      const versements_sans_virement = payouts
        .filter((p) => !used.has(String(p.date_versement)) && String(p.date_versement) >= from && String(p.date_versement) <= to)
        .map((p) => ({ date_versement: p.date_versement, paiements: p.paiements, total_euros: euros(p.total) }));
      const haDebit = haRows.reduce((s, r) => s + Number(r.debit), 0);
      const haCredit = haRows.reduce((s, r) => s + Number(r.credit), 0);
      const recu = bankRows.reduce((s, r) => s + Number(r.debit) - Number(r.credit), 0);
      const verse = payouts
        .filter((p) => String(p.date_versement) >= from && String(p.date_versement) <= to)
        .reduce((s, p) => s + Number(p.total), 0);
      return {
        periode: { du: from, au: to },
        compte_helloasso: {
          code: ha, ecritures: haRows.length, debit_euros: euros(haDebit), credit_euros: euros(haCredit),
          solde_euros: euros(haDebit - haCredit),
        },
        virements_recus_sur_banque: { code: bank, nombre: bankRows.length, total_euros: euros(recu) },
        versements_selon_extension_euros: euros(verse),
        ecart_banque_moins_extension_euros: euros(recu - verse),
        virements,
        versements_sans_virement,
        a_savoir:
          "Si les commandes sont synchronisées par l'extension, le compte HelloAsso est débité des recettes et crédité de chaque virement : " +
          "son solde = paiements encaissés pas encore reversés. Un virement dont la contrepartie n'est pas le compte HelloAsso " +
          "(ex. 471) compterait les recettes deux fois une fois la synchronisation faite.",
      };
    }),
  );
}
