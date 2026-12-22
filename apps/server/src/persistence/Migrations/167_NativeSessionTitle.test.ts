import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@liverary/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const at = "2026-12-01T00:00:00.000Z";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("167_NativeSessionTitle", (it) => {
  it.effect("records the title each stored conversation was imported with", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 166 });
      for (const id of ["imported", "local"]) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_threads (
            provider_thread_id, thread_id, provider, driver, provider_instance_id, status, updated_at, payload_json
          ) VALUES (${id}, ${`thread:${id}`}, 'codex', 'codex', 'codex', 'idle', ${at}, '{}')
        `;
        yield* sql`
          INSERT INTO native_session_sync (provider_thread_id, native_id, native_state, native_updated_at)
          VALUES (${id}, ${id}, 'active', ${at})
        `;
      }
      yield* sql`
        INSERT INTO orchestration_v2_events (event_id, thread_id, event_type, occurred_at, payload_json)
        VALUES ('native-session:thread:imported:created', 'thread:imported', 'thread.created', ${at},
          ${JSON.stringify({ title: "First line" })})
      `;

      yield* runMigrations({ toMigrationInclusive: 167 });

      const rows = yield* sql<{ readonly id: string; readonly title: string | null }>`
        SELECT provider_thread_id AS id, native_title AS title FROM native_session_sync ORDER BY id
      `;
      assert.deepEqual(rows, [
        { id: "imported", title: "First line" },
        { id: "local", title: null },
      ]);
    }),
  );
});
