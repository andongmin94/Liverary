import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** Remembers the provider's title, so a title chosen in Liverary is never replaced. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE native_session_sync ADD COLUMN native_title TEXT`;
  yield* sql`
    UPDATE native_session_sync SET native_title = (
      SELECT json_extract(event.payload_json, '$.title')
      FROM orchestration_v2_projection_provider_threads AS thread
      JOIN orchestration_v2_events AS event
        ON event.event_id = 'native-session:' || thread.thread_id || ':created'
      WHERE thread.provider_thread_id = native_session_sync.provider_thread_id
    )
  `;
});
