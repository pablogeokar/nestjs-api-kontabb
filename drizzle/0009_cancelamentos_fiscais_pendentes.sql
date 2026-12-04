CREATE TABLE "cancelamentos_fiscais_pendentes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"cliente_id" uuid NOT NULL,
	"chave_acesso" text NOT NULL,
	"tipo_documento" text NOT NULL,
	"protocolo" text,
	"data_evento" timestamp,
	"criado_em" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "chk_cancelamentos_pendentes_chave" CHECK (length("cancelamentos_fiscais_pendentes"."chave_acesso") = 44),
	CONSTRAINT "chk_cancelamentos_pendentes_tipo" CHECK ("cancelamentos_fiscais_pendentes"."tipo_documento" IN ('NFE', 'CTE'))
);
--> statement-breakpoint
ALTER TABLE "cancelamentos_fiscais_pendentes" ADD CONSTRAINT "cancelamentos_fiscais_pendentes_cliente_id_clientes_id_fk" FOREIGN KEY ("cliente_id") REFERENCES "public"."clientes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uidx_cancelamentos_pendentes_cliente_chave" ON "cancelamentos_fiscais_pendentes" USING btree ("cliente_id","chave_acesso");--> statement-breakpoint
CREATE INDEX "idx_cancelamentos_pendentes_chave" ON "cancelamentos_fiscais_pendentes" USING btree ("chave_acesso");