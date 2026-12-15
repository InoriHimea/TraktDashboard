ALTER TABLE "rss_connections"
    ADD COLUMN IF NOT EXISTS "revision" integer NOT NULL DEFAULT 0;
--> statement-breakpoint
DO $$ BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'rss_connections_revision_bounds'
          AND conrelid = 'rss_connections'::regclass
    ) THEN
        ALTER TABLE "rss_connections"
            ADD CONSTRAINT "rss_connections_revision_bounds"
            CHECK ("revision" >= 0);
    END IF;
END $$;
