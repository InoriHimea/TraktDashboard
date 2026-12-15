CREATE TABLE IF NOT EXISTS "trakt_refresh_attempts" (
    "token_fingerprint" text PRIMARY KEY,
    "attempted_at" timestamp with time zone DEFAULT now() NOT NULL
);
