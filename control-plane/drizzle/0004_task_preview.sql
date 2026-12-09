SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "preview_manifest" jsonb;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "preview_ready_at" timestamp with time zone;