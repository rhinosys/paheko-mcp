/**
 * Client HTTP minimal pour l'API REST de Paheko.
 * Doc : https://paheko.cloud/api (copie de la doc incluse dans Paheko)
 */

export class PahekoError extends Error {
  constructor(
    message: string,
    public status: number,
    public body?: unknown,
  ) {
    super(message);
  }
}

export interface PahekoConfig {
  url: string;
  user: string;
  password: string;
  timeoutMs?: number;
}

type Query = Record<string, string | number | boolean | undefined>;

export class PahekoClient {
  private base: string;
  private auth: string;
  private timeoutMs: number;

  constructor(cfg: PahekoConfig) {
    // Accepte "https://asso.paheko.cloud", ".../", ".../api" ou ".../api/"
    let base = cfg.url.trim().replace(/\/+$/, "");
    if (!/\/api$/.test(base)) base += "/api";
    this.base = base;
    this.auth = "Basic " + Buffer.from(`${cfg.user}:${cfg.password}`).toString("base64");
    this.timeoutMs = cfg.timeoutMs ?? 60_000;
  }

  private buildUrl(path: string, query?: Query): string {
    const url = new URL(`${this.base}/${path.replace(/^\/+/, "")}`);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined) url.searchParams.set(k, String(v));
      }
    }
    return url.toString();
  }

  async request(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    opts: { query?: Query; json?: unknown; body?: string | Uint8Array; contentType?: string } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = {
      Authorization: this.auth,
      Accept: "application/json",
    };
    let body: BodyInit | undefined;
    if (opts.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(opts.json);
    } else if (opts.body !== undefined) {
      headers["Content-Type"] = opts.contentType ?? "text/plain; charset=utf-8";
      body = opts.body as BodyInit;
    }

    const res = await fetch(this.buildUrl(path, opts.query), {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(this.timeoutMs),
      // Ne pas suivre les redirections : un SSO (ex. YunoHost) renverrait sa page HTML en 200.
      redirect: "manual",
    });

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location") ?? "?";
      const host = (() => { try { return new URL(loc).host + new URL(loc).pathname; } catch { return loc; } })();
      throw new PahekoError(
        `Paheko ${method} /${path} → redirection HTTP ${res.status} vers ${host} : l'API est interceptée (SSO / portail ?). ` +
          `Rendez le chemin /api accessible sans SSO (YunoHost : permission « api » ouverte aux visitors).`,
        res.status,
        null,
      );
    }
    const ctype = res.headers.get("content-type") ?? "";
    if (res.ok && /text\/html/i.test(ctype)) {
      throw new PahekoError(
        `Paheko ${method} /${path} → réponse HTML au lieu de JSON (vérifiez PAHEKO_URL ou un éventuel SSO devant l'API).`,
        res.status,
        null,
      );
    }

    if (!res.ok) {
      const text = await res.text();
      let parsed: unknown = text;
      let msg = text;
      try {
        parsed = JSON.parse(text);
        if (parsed && typeof parsed === "object" && "error" in parsed) {
          msg = String((parsed as { error: unknown }).error);
        }
      } catch {
        // Réponse non JSON (souvent une page HTML) : on ne garde qu'un extrait court.
        const title = /<title>([^<]*)<\/title>/i.exec(text)?.[1];
        const plain = text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
        msg = title ?? (plain.length > 300 ? plain.slice(0, 300) + "…" : plain);
        if (res.status === 404) msg += " (vérifiez PAHEKO_URL)";
      }
      if (res.status === 401) msg = `Authentification refusée (vérifiez PAHEKO_USER / PAHEKO_PASSWORD). ${msg}`;
      throw new PahekoError(`Paheko ${method} /${path} → HTTP ${res.status} : ${msg}`.trim(), res.status, parsed);
    }
    return res;
  }

  /** Renvoie le JSON (ou le texte brut si la réponse n'est pas du JSON). */
  async call(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    opts: { query?: Query; json?: unknown; body?: string | Uint8Array; contentType?: string } = {},
  ): Promise<unknown> {
    const res = await this.request(method, path, opts);
    const text = await res.text();
    if (!text) return { ok: true, status: res.status };
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  async sql(sql: string): Promise<Record<string, unknown>[]> {
    const r = (await this.call("POST", "sql", { json: { sql } })) as { results?: Record<string, unknown>[] };
    return r?.results ?? [];
  }

  async download(path: string, query?: Query): Promise<Uint8Array> {
    const res = await this.request("GET", path, { query });
    return new Uint8Array(await res.arrayBuffer());
  }
}
