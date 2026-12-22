import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@liverary/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const at = "2026-12-01T00:00:00.000Z";
const notice = "<task-notification>\n<task-id>a</task-id>\n</task-notification>";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("168_NativeSessionNotices", (it) => {
  it.effect("removes imported Claude notices and keeps what people wrote", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 167 });
      const messages = [
        ["native-session:p:notice", "user", notice],
        ["native-session:p:event", "user", "<side-sessions-event>x</side-sessions-event>"],
        ["native-session:p:output", "user", "<local-command-stdout>x</local-command-stdout>"],
        ["native-session:p:question", "user", `Explain ${notice}`],
        ["native-session:p:followup", "user", `${notice} Why?`],
        ["native-session:p:answer", "assistant", notice],
        ["message:local", "user", notice],
      ] as const;
      let ordinal = 0;
      for (const [id, role, text] of messages) {
        ordinal++;
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages
            (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
          VALUES (${id}, 't', ${role}, 0, ${at}, ${at}, ${JSON.stringify({ text })})
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items
            (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
          VALUES (${id}, 't', ${ordinal}, ${`${role}_message`}, 'completed', ${at}, '{}')
        `;
        yield* sql`
          INSERT INTO orchestration_v2_turn_item_positions (thread_id, turn_item_id, ordinal)
          VALUES ('t', ${id}, ${ordinal})
        `;
      }

      yield* runMigrations({ toMigrationInclusive: 168 });

      const kept = messages.slice(3).map(([id]) => id);
      assert.deepEqual(
        (yield* sql<{ readonly id: string }>`
          SELECT turn_item_id AS id FROM orchestration_v2_projection_turn_items ORDER BY ordinal
        `).map(({ id }) => id),
        kept,
      );
      assert.deepEqual(
        (yield* sql<{ readonly id: string }>`
          SELECT turn_item_id AS id FROM orchestration_v2_turn_item_positions ORDER BY ordinal
        `).map(({ id }) => id),
        kept,
      );
      assert.sameMembers(
        (yield* sql<{ readonly id: string }>`
          SELECT message_id AS id FROM orchestration_v2_projection_messages
        `).map(({ id }) => id),
        kept,
      );
    }),
  );
});
