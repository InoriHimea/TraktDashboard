CREATE TABLE IF NOT EXISTS "rss_templates" (
  "id" serial PRIMARY KEY,
  "user_id" integer NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "name" text NOT NULL,
  "source" text NOT NULL,
  "config" jsonb NOT NULL,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "rss_templates_user_idx" ON "rss_templates" ("user_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "rss_drafts" (
  "id" serial PRIMARY KEY,
  "user_id" integer NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "template_id" integer NOT NULL REFERENCES "rss_templates"("id"),
  "request_id" text NOT NULL,
  "payload_hash" text NOT NULL,
  "feed_url_cipher" text NOT NULL,
  "binding" jsonb NOT NULL,
  "template_snapshot" jsonb NOT NULL,
  "status" text NOT NULL DEFAULT 'draft',
  "preview" jsonb,
  "remote_task_id" integer,
  "error" text,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "rss_drafts_user_request_idx" ON "rss_drafts" ("user_id", "request_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "rss_drafts_user_payload_idx" ON "rss_drafts" ("user_id", "payload_hash");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "rss_drafts_user_idx" ON "rss_drafts" ("user_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "rss_connections" (
  "user_id" integer PRIMARY KEY REFERENCES "users"("id") ON DELETE CASCADE,
  "origin" text NOT NULL,
  "read_token_cipher" text,
  "session_cookie_cipher" text,
  "allow_create_disabled" boolean NOT NULL DEFAULT false,
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "rss_extension_keys" (
  "id" serial PRIMARY KEY,
  "user_id" integer NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "label" text NOT NULL,
  "token_hash" text NOT NULL,
  "prefix" text NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "revoked_at" timestamp with time zone,
  "last_used_at" timestamp with time zone,
  "created_at" timestamp with time zone NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "rss_extension_keys_hash_idx" ON "rss_extension_keys" ("token_hash");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "rss_extension_keys_user_idx" ON "rss_extension_keys" ("user_id");
