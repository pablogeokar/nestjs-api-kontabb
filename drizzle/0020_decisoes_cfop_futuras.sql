CREATE TABLE "fiscal_decisoes_cfop_futuras" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"grupo_id" uuid NOT NULL,
	"versao" integer NOT NULL,
	"cliente_id" uuid NOT NULL,
	"contraparte_cnpj_cpf" text NOT NULL,
	"codigo_produto" text NOT NULL,
	"ncm" varchar(8) NOT NULL,
	"cfop_xml" varchar(4) NOT NULL,
	"tipo_operacao" varchar(7) NOT NULL,
	"cst_icms_origem" varchar(3),
	"csosn_origem" varchar(4),
	"cfop_destino" varchar(4) NOT NULL,
	"modo" varchar(12) NOT NULL,
	"data_inicio" date NOT NULL,
	"ativada_em" timestamp DEFAULT now() NOT NULL,
	"encerrada_em" timestamp,
	"estado" varchar(12) DEFAULT 'ATIVA' NOT NULL,
	"justificativa" text NOT NULL,
	"autor_user_id" text NOT NULL,
	"encerrada_por_user_id" text,
	"motivo_encerramento" text,
	"origem_item_id" uuid,
	"origem_lote_id" uuid,
	"criado_em" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "chk_decisoes_cfop_futuras_modo" CHECK ("fiscal_decisoes_cfop_futuras"."modo" IN ('SUGERIR', 'AUTOMATICO')),
	CONSTRAINT "chk_decisoes_cfop_futuras_estado" CHECK (("fiscal_decisoes_cfop_futuras"."estado" = 'ATIVA' AND "fiscal_decisoes_cfop_futuras"."encerrada_em" IS NULL) OR ("fiscal_decisoes_cfop_futuras"."estado" IN ('PAUSADA', 'SUBSTITUIDA') AND "fiscal_decisoes_cfop_futuras"."encerrada_em" IS NOT NULL)),
	CONSTRAINT "chk_decisoes_cfop_futuras_operacao" CHECK ("fiscal_decisoes_cfop_futuras"."tipo_operacao" IN ('ENTRADA', 'SAIDA')),
	CONSTRAINT "chk_decisoes_cfop_futuras_cfops" CHECK ("fiscal_decisoes_cfop_futuras"."cfop_xml" ~ '^[1-7][0-9]{3}$' AND "fiscal_decisoes_cfop_futuras"."cfop_destino" ~ '^[1-7][0-9]{3}$'),
	CONSTRAINT "chk_decisoes_cfop_futuras_versao" CHECK ("fiscal_decisoes_cfop_futuras"."versao" >= 1)
);
--> statement-breakpoint
ALTER TABLE "documentos_fiscais_itens" ADD COLUMN "cfop_decisao_futura_id" uuid;--> statement-breakpoint
ALTER TABLE "fiscal_decisoes_cfop_futuras" ADD CONSTRAINT "fiscal_decisoes_cfop_futuras_cliente_id_clientes_id_fk" FOREIGN KEY ("cliente_id") REFERENCES "public"."clientes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fiscal_decisoes_cfop_futuras" ADD CONSTRAINT "fiscal_decisoes_cfop_futuras_autor_user_id_user_id_fk" FOREIGN KEY ("autor_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fiscal_decisoes_cfop_futuras" ADD CONSTRAINT "fiscal_decisoes_cfop_futuras_encerrada_por_user_id_user_id_fk" FOREIGN KEY ("encerrada_por_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uidx_decisoes_cfop_futuras_versao" ON "fiscal_decisoes_cfop_futuras" USING btree ("grupo_id","versao");--> statement-breakpoint
CREATE UNIQUE INDEX "uidx_decisoes_cfop_futuras_ativa" ON "fiscal_decisoes_cfop_futuras" USING btree ("cliente_id","contraparte_cnpj_cpf","codigo_produto","ncm","cfop_xml","tipo_operacao",coalesce("cst_icms_origem", ''),coalesce("csosn_origem", '')) WHERE "fiscal_decisoes_cfop_futuras"."estado" = 'ATIVA';--> statement-breakpoint
CREATE INDEX "idx_decisoes_cfop_futuras_busca" ON "fiscal_decisoes_cfop_futuras" USING btree ("cliente_id","codigo_produto","ativada_em");--> statement-breakpoint
ALTER TABLE "documentos_fiscais_itens" ADD CONSTRAINT "fk_df_itens_decisao_futura" FOREIGN KEY ("cfop_decisao_futura_id") REFERENCES "public"."fiscal_decisoes_cfop_futuras"("id") ON DELETE no action ON UPDATE no action;