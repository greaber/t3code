import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE peer_reconnect_waits (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('node', 'environment')),
      target TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      outcome TEXT CHECK (outcome IN ('ready', 'failed')),
      detail TEXT
    )
  `;
  // A new outage can start while the previous notice is still being delivered.
  yield* sql`
    CREATE UNIQUE INDEX peer_reconnect_pending
    ON peer_reconnect_waits(kind, target, thread_id) WHERE outcome IS NULL
  `;
});
