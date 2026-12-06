CREATE TABLE "documentos_fiscais_itens_historico" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"documento_fiscal_id" uuid NOT NULL,
	"cliente_id" uuid NOT NULL,
	"item_id_original" uuid NOT NULL,
	"numero_item" integer NOT NULL,
	"codigo_produto" text,
	"motivo" varchar(30) NOT NULL,
	"snapshot" jsonb NOT NULL,
	"arquivado_em" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_item_historico_motivo" CHECK ("documentos_fiscais_itens_historico"."motivo" IN ('AUSENTE_NO_XML', 'POSICAO_REUSADA'))
);
--> statement-breakpoint
ALTER TABLE "documentos_fiscais_itens_historico" ADD CONSTRAINT "fk_item_historico_documento" FOREIGN KEY ("documento_fiscal_id") REFERENCES "public"."documentos_fiscais"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "documentos_fiscais_itens_historico" ADD CONSTRAINT "fk_item_historico_cliente" FOREIGN KEY ("cliente_id") REFERENCES "public"."clientes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_item_historico_documento" ON "documentos_fiscais_itens_historico" USING btree ("documento_fiscal_id");--> statement-breakpoint
CREATE INDEX "idx_item_historico_item_original" ON "documentos_fiscais_itens_historico" USING btree ("item_id_original");