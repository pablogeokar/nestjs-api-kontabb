CREATE TABLE "fiscal_revisao_cfop_lotes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"cliente_id" uuid NOT NULL,
	"ator_user_id" text NOT NULL,
	"competencia" varchar(7) NOT NULL,
	"data_inicio" date NOT NULL,
	"data_fim" date NOT NULL,
	"cfop_destino" varchar(4) NOT NULL,
	"justificativa" text,
	"criterio" jsonb NOT NULL,
	"itens" jsonb NOT NULL,
	"totais" jsonb NOT NULL,
	"versao" varchar(64) NOT NULL,
	"estado" varchar(12) DEFAULT 'PREVIA' NOT NULL,
	"chave_idempotencia" varchar(64),
	"resultado" jsonb,
	"criado_em" timestamp with time zone DEFAULT now() NOT NULL,
	"expira_em" timestamp with time zone NOT NULL,
	"aplicado_em" timestamp with time zone,
	CONSTRAINT "chk_revisao_cfop_lotes_estado" CHECK ("fiscal_revisao_cfop_lotes"."estado" IN ('PREVIA', 'APLICADA')),
	CONSTRAINT "chk_revisao_cfop_lotes_aplicada" CHECK (("fiscal_revisao_cfop_lotes"."estado" = 'PREVIA' AND "fiscal_revisao_cfop_lotes"."chave_idempotencia" IS NULL AND "fiscal_revisao_cfop_lotes"."resultado" IS NULL AND "fiscal_revisao_cfop_lotes"."aplicado_em" IS NULL) OR ("fiscal_revisao_cfop_lotes"."estado" = 'APLICADA' AND "fiscal_revisao_cfop_lotes"."chave_idempotencia" IS NOT NULL AND "fiscal_revisao_cfop_lotes"."resultado" IS NOT NULL AND "fiscal_revisao_cfop_lotes"."aplicado_em" IS NOT NULL)),
	CONSTRAINT "chk_revisao_cfop_lotes_cfop" CHECK ("fiscal_revisao_cfop_lotes"."cfop_destino" ~ '^[1-7][0-9]{3}$')
);
--> statement-breakpoint
ALTER TABLE "fiscal_revisao_cfop_lotes" ADD CONSTRAINT "fiscal_revisao_cfop_lotes_cliente_id_clientes_id_fk" FOREIGN KEY ("cliente_id") REFERENCES "public"."clientes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fiscal_revisao_cfop_lotes" ADD CONSTRAINT "fiscal_revisao_cfop_lotes_ator_user_id_user_id_fk" FOREIGN KEY ("ator_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_revisao_cfop_lotes_cliente" ON "fiscal_revisao_cfop_lotes" USING btree ("cliente_id","criado_em");--> statement-breakpoint
CREATE UNIQUE INDEX "uidx_revisao_cfop_lotes_chave" ON "fiscal_revisao_cfop_lotes" USING btree ("chave_idempotencia");