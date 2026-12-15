CREATE TABLE IF NOT EXISTS "rss_lifecycle_policies" (
  "draft_id" integer PRIMARY KEY REFERENCES "rss_drafts"("id") ON DELETE CASCADE,
  "enabled" boolean NOT NULL DEFAULT false,
  "interval_minutes" integer NOT NULL DEFAULT 60,
  "revision" integer NOT NULL DEFAULT 1,
  "check_sequence" integer NOT NULL DEFAULT 0,
  "last_fingerprint" text,
  "last_started_at" timestamp with time zone,
  "last_checked_at" timestamp with time zone,
  "last_outcome" text,
  "next_run_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "rss_lifecycle_policies_bounds" CHECK ("interval_minutes" BETWEEN 5 AND 1440 AND "revision" > 0 AND "check_sequence" >= 0)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "rss_lifecycle_policies_due_idx" ON "rss_lifecycle_policies" ("enabled", "next_run_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "rss_lifecycle_checks" (
  "id" serial PRIMARY KEY,
  "draft_id" integer NOT NULL REFERENCES "rss_drafts"("id") ON DELETE CASCADE,
  "sequence" integer NOT NULL,
  "policy_revision" integer NOT NULL,
  "fingerprint" text NOT NULL,
  "decision" text NOT NULL,
  "preview" jsonb,
  "error_code" text,
  "trigger" text NOT NULL,
  "started_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "rss_lifecycle_checks_bounds" CHECK ("sequence" > 0 AND "policy_revision" > 0 AND "trigger" IN ('manual', 'scheduled')),
  CONSTRAINT "rss_lifecycle_checks_readonly" CHECK (coalesce((
    ("decision" = 'error' AND "preview" IS NULL AND "error_code" = 'preview-read-failed') OR
    ("decision" IN ('pause-candidate', 'keep', 'blocked') AND "error_code" IS NULL AND
     jsonb_typeof("preview") = 'object' AND "preview"->>'decision' = "decision" AND
     "preview"->'readOnly' = 'true'::jsonb AND "preview"->'executionAllowed' = 'false'::jsonb AND
     "preview"->'remoteVerified' = 'false'::jsonb AND "preview"->>'freshness' = 'unverified')
  ), false))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "rss_lifecycle_checks_sequence_idx" ON "rss_lifecycle_checks" ("draft_id", "sequence");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "rss_lifecycle_checks_recent_idx" ON "rss_lifecycle_checks" ("draft_id", "created_at");
