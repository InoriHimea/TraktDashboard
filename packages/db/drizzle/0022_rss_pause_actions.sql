CREATE TABLE IF NOT EXISTS "rss_pause_actions" (
  "id" serial PRIMARY KEY,
  "user_id" integer NOT NULL REFERENCES "users"("id") ON DELETE RESTRICT,
  "operation_key" text NOT NULL,
  "connection_namespace" text NOT NULL,
  "connection_generation" bigint NOT NULL,
  "remote_task_id" integer NOT NULL,
  "request_digest" text NOT NULL,
  "claim_token" uuid NOT NULL,
  "status" text NOT NULL DEFAULT 'started',
  "result_code" text,
  "result_phase" text,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "finished_at" timestamp with time zone,
  CONSTRAINT "rss_pause_actions_bounds" CHECK (
    "user_id" > 0 AND "remote_task_id" BETWEEN 1 AND 2147483647 AND
    "connection_generation" BETWEEN 1 AND 9007199254740991 AND
    length("operation_key") = 64 AND "operation_key" ~ '^[a-f0-9]{64}$' AND
    length("connection_namespace") = 64 AND "connection_namespace" ~ '^[a-f0-9]{64}$' AND
    length("request_digest") = 64 AND "request_digest" ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT "rss_pause_actions_outcome" CHECK (coalesce((
    ("status" = 'started' AND "result_code" IS NULL AND "result_phase" IS NULL AND "finished_at" IS NULL) OR
    ("status" = 'not_attempted' AND "result_code" IN (
      'PAUSE_NOT_OPTED_IN', 'SCHEDULER_REBUILD_NOT_ACCEPTED', 'INVALID_INPUT',
      'PRE_READ_FAILED', 'TARGET_NOT_UNIQUE', 'TARGET_UNSUPPORTED', 'SNAPSHOT_MISMATCH'
    ) AND "result_phase" IS NULL AND "finished_at" IS NOT NULL) OR
    ("status" IN ('disabled_observed_without_post', 'handler_ack_and_disabled_observed') AND
      "result_code" IS NULL AND "result_phase" IS NULL AND "finished_at" IS NOT NULL) OR
    ("status" = 'uncertain' AND "finished_at" IS NOT NULL AND (
      ("result_phase" = 'post' AND "result_code" IN ('POST_EXCEPTION', 'ACK_UNACCEPTED')) OR
      ("result_phase" = 'readback' AND "result_code" IN ('READBACK_FAILED', 'READBACK_MISMATCH')) OR
      ("result_phase" = 'unknown' AND "result_code" = 'ADAPTER_EXCEPTION')
    ))
  ), false))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "rss_pause_actions_user_key_idx"
  ON "rss_pause_actions" ("user_id", "operation_key");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "rss_pause_actions_pending_target_idx"
  ON "rss_pause_actions" ("user_id", "connection_namespace", "connection_generation", "remote_task_id")
  WHERE "status" IN ('started', 'uncertain');
