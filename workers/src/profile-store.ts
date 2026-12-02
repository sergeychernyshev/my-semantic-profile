import { DurableObject } from "cloudflare:workers";
import type { StoredQuad } from "./rdf/terms";

export interface ImportMeta {
  source: string;
  base: string;
  format: string;
}

export interface ImportRecord extends ImportMeta {
  id: number;
  count: number;
  at: string;
}

export interface ImportResult {
  importId: number;
  parsed: number;
  added: number;
  total: number;
}

/**
 * One Durable Object per profile. Its SQLite database is the source of
 * truth that replaces the old writable foaf.rdf file.
 */
export class ProfileStore extends DurableObject {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS quads (
        s      TEXT NOT NULL,
        s_type TEXT NOT NULL CHECK (s_type IN ('iri', 'bnode')),
        p      TEXT NOT NULL,
        o      TEXT NOT NULL,
        o_type TEXT NOT NULL CHECK (o_type IN ('iri', 'bnode', 'literal')),
        dt     TEXT NOT NULL DEFAULT '',
        lang   TEXT NOT NULL DEFAULT '',
        import_id INTEGER,
        PRIMARY KEY (s, s_type, p, o, o_type, dt, lang)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS quads_po ON quads (p, o);
      CREATE TABLE IF NOT EXISTS imports (
        id     INTEGER PRIMARY KEY AUTOINCREMENT,
        source TEXT NOT NULL,
        base   TEXT NOT NULL,
        format TEXT NOT NULL,
        count  INTEGER NOT NULL,
        at     TEXT NOT NULL
      );
    `);
  }

  /**
   * Store parsed quads. Blank-node labels are scoped to the import
   * ("i<id>_<label>"), so two imports can never merge each other's blank
   * nodes by accident.
   */
  importQuads(rows: StoredQuad[], meta: ImportMeta, replace: boolean): ImportResult {
    return this.ctx.storage.transactionSync(() => {
      if (replace) this.sql.exec("DELETE FROM quads");
      const before = this.count();
      const importId = this.sql
        .exec<{ id: number }>(
          "INSERT INTO imports (source, base, format, count, at) VALUES (?, ?, ?, ?, ?) RETURNING id",
          meta.source,
          meta.base,
          meta.format,
          rows.length,
          new Date().toISOString(),
        )
        .one().id;
      const scope = (label: string) => `i${importId}_${label.replace(/[^\w-]/g, "_")}`;
      for (const r of rows) {
        this.sql.exec(
          "INSERT OR IGNORE INTO quads (s, s_type, p, o, o_type, dt, lang, import_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          r.sType === "bnode" ? scope(r.s) : r.s,
          r.sType,
          r.p,
          r.oType === "bnode" ? scope(r.o) : r.o,
          r.oType,
          r.dt,
          r.lang,
          importId,
        );
      }
      const total = this.count();
      return { importId, parsed: rows.length, added: total - before, total };
    });
  }

  getQuads(): StoredQuad[] {
    return this.sql
      .exec<{ s: string; s_type: string; p: string; o: string; o_type: string; dt: string; lang: string }>(
        "SELECT s, s_type, p, o, o_type, dt, lang FROM quads ORDER BY s_type DESC, s, p, o",
      )
      .toArray()
      .map((r) => ({
        s: r.s,
        sType: r.s_type as StoredQuad["sType"],
        p: r.p,
        o: r.o,
        oType: r.o_type as StoredQuad["oType"],
        dt: r.dt,
        lang: r.lang,
      }));
  }

  listImports(): ImportRecord[] {
    return this.sql
      .exec<{ id: number; source: string; base: string; format: string; count: number; at: string }>(
        "SELECT id, source, base, format, count, at FROM imports ORDER BY id DESC",
      )
      .toArray()
      .map((r) => ({ ...r }));
  }

  clear(): { total: number } {
    this.sql.exec("DELETE FROM quads");
    return { total: 0 };
  }

  private count(): number {
    return this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM quads").one().n;
  }
}
