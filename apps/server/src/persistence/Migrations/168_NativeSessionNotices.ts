import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

const NOTICE_TAGS = ["task-notification", "side-sessions-event", "local-command-stdout"];

/** Claude's own notices were imported as messages the user had sent. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TEMP TABLE native_session_notices (id TEXT PRIMARY KEY)`;
  for (const tag of NOTICE_TAGS)
    yield* sql`
      INSERT INTO native_session_notices (id)
      SELECT message_id FROM orchestration_v2_projection_messages
      WHERE message_id LIKE 'native-session:%'
        AND role = 'user'
        AND json_valid(payload_json)
        AND json_extract(payload_json, '$.text') LIKE ${`<${tag}>%</${tag}>`}
    `;
  yield* sql`
    DELETE FROM orchestration_v2_turn_item_positions
    WHERE turn_item_id IN (SELECT id FROM native_session_notices)
  `;
  yield* sql`
    DELETE FROM orchestration_v2_projection_turn_items
    WHERE turn_item_id IN (SELECT id FROM native_session_notices)
  `;
  yield* sql`
    DELETE FROM orchestration_v2_projection_messages
    WHERE message_id IN (SELECT id FROM native_session_notices)
  `;
  yield* sql`DROP TABLE native_session_notices`;
});
