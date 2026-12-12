ALTER TABLE "financeiro_faturas" ADD COLUMN "tipo" varchar(20) DEFAULT 'REGULAR' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uidx_fin_faturas_cliente_competencia_tipo" ON "financeiro_faturas" USING btree ("cliente_id","competencia","tipo") WHERE "financeiro_faturas"."status" <> 'CANCELADA';--> statement-breakpoint
DROP INDEX "uidx_fin_faturas_cliente_competencia";--> statement-breakpoint
ALTER TABLE "financeiro_faturas" ADD CONSTRAINT "chk_fin_faturas_tipo" CHECK ("financeiro_faturas"."tipo" IN ('REGULAR', 'DECIMO_TERCEIRO'));
