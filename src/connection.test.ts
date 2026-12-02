import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { connectionOf } from "./connection.ts";

test("queues sessions on one bun:sqlite handle, even after a failed one", async () => {
  const conn = connectionOf(new Database(":memory:"));
  const events: string[] = [];
  const session = (name: string, fail = false) =>
    conn.session(async () => {
      events.push(`${name} start`);
      await Bun.sleep(5);
      events.push(`${name} end`);
      if (fail) {
        throw new Error(name);
      }
    });

  const results = await Promise.allSettled([session("a", true), session("b"), session("c")]);

  expect(events).toEqual(["a start", "a end", "b start", "b end", "c start", "c end"]);
  expect(results.map((result) => result.status)).toEqual(["rejected", "fulfilled", "fulfilled"]);
});
