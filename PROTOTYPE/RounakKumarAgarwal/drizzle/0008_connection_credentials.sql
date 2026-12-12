ALTER TABLE "connections" ADD COLUMN "credentials_ciphertext" text;--> statement-breakpoint
ALTER TABLE "connections" ADD COLUMN "display_name" text;--> statement-breakpoint
ALTER TABLE "connections" ADD COLUMN "webhook_verify_token" text;--> statement-breakpoint
ALTER TABLE "connections" ADD COLUMN "verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "connections" ADD COLUMN "replaced_by_id" uuid;