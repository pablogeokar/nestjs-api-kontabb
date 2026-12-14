ALTER TABLE "guias" DROP CONSTRAINT "chk_guias_periodo";--> statement-breakpoint
ALTER TABLE "guias" ADD CONSTRAINT "chk_guias_periodo" CHECK ("guias"."periodo" ~ '^(0[1-9]|1[0-3])/[0-9]{4}$');