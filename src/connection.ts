// The migrator runs against either a Bun.SQL client (PostgreSQL, MySQL,
// MariaDB, SQLite) or a bun:sqlite Database. bun:sqlite is accepted for one
// reason: Bun.SQL cannot load SQLite extensions yet (oven-sh/bun#22063), so
// a database that needs one has to be migrated on the handle that loaded it.
//
// Both drivers are wrapped here in one small Connection. Past this file the
// migrator knows which SQL dialect it speaks, never which driver it has.

import type { SQL } from "bun";
import { Database } from "bun:sqlite";

import { RatchetError } from "./errors.ts";

export type Dialect = "postgres" | "mysql" | "sqlite";

export type Connection = {
  dialect: Dialect;
  /** Tagged template. Values are bound as parameters; an Identifier is inlined as a quoted name. */
  query<T>(strings: TemplateStringsArray, ...values: Value[]): Promise<T[]>;
  /** Runs one piece of migration SQL exactly as written. */
  run(statement: string): Promise<void>;
  /** On SQLite the transaction is BEGIN IMMEDIATE, which takes the write lock up front. */
  transaction<T>(fn: (tx: Connection) => Promise<T>): Promise<T>;
  /** Runs fn with exclusive use of one connection, so session-level locks hold. */
  session<T>(fn: (conn: Connection) => Promise<T>): Promise<T>;
};

type Value = string | number | Identifier;

/** A table name to inline into a query. Only for names checked by normalizeTable. */
export class Identifier {
  constructor(readonly name: string) {}
}

export function connectionOf(db: SQL | Database): Connection {
  return db instanceof Database ? fromSqlite(db) : fromBunSql(db, dialectOf(db));
}

function fromBunSql(client: SQL, dialect: Dialect): Connection {
  const conn: Connection = {
    dialect,

    query(strings, ...values) {
      return client(strings, ...values.map((v) => (v instanceof Identifier ? client(v.name) : v)));
    },

    async run(statement) {
      await client.unsafe(statement).simple();
    },

    transaction(fn) {
      const body = (tx: SQL) => fn(fromBunSql(tx, dialect));
      return dialect === "sqlite" ? client.begin("immediate", body) : client.begin(body);
    },

    async session(fn) {
      // A Bun.SQL SQLite client is a single connection already.
      if (dialect === "sqlite") {
        return fn(conn);
      }

      const reserved = await client.reserve();
      try {
        return await fn(fromBunSql(reserved, dialect));
      } finally {
        await reserved.release();
      }
    },
  };
  return conn;
}

function dialectOf(client: SQL): Dialect {
  const adapter = (client.options as { adapter?: string }).adapter ?? "postgres";

  switch (adapter) {
    case "postgres":
    case "sqlite":
      return adapter;
    case "mysql":
    case "mariadb":
      return "mysql";
    default:
      throw new RatchetError(`unsupported Bun.SQL adapter "${adapter}".`);
  }
}

// bun:sqlite is synchronous, but the migrator awaits between statements, so
// two migrations on the same handle would interleave inside one transaction.
// Each handle's sessions are queued instead. Other handles in the same process
// are not covered: a synchronous busy wait there would block the very event
// loop that has to finish the transaction holding the lock.
const sessions = new WeakMap<Database, Promise<unknown>>();

function fromSqlite(db: Database): Connection {
  const conn: Connection = {
    dialect: "sqlite",

    async query<T>(strings: TemplateStringsArray, ...values: Value[]) {
      let text = strings[0]!;
      const params: (string | number)[] = [];
      values.forEach((value, i) => {
        if (value instanceof Identifier) {
          text += `"${value.name}"`;
        } else {
          text += "?";
          params.push(value);
        }
        text += strings[i + 1];
      });
      return db.query<T, (string | number)[]>(text).all(...params);
    },

    async run(statement) {
      db.run(statement);
    },

    async transaction(fn) {
      db.run("BEGIN IMMEDIATE");
      try {
        const result = await fn(conn);
        db.run("COMMIT");
        return result;
      } catch (error) {
        // SQLite rolls back on its own after some errors, such as SQLITE_FULL.
        if (db.inTransaction) {
          db.run("ROLLBACK");
        }
        throw error;
      }
    },

    session(fn) {
      const result = (sessions.get(db) ?? Promise.resolve()).then(() => fn(conn));
      // The queue only needs to know when a session ends; the caller gets its error.
      sessions.set(
        db,
        result.catch(() => {}),
      );
      return result;
    },
  };
  return conn;
}
