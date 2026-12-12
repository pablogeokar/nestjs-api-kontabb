ALTER TABLE "nfse_comandos" ADD COLUMN "confirmacao_real" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "nfse_comandos" ADD COLUMN "evento_id" uuid;--> statement-breakpoint
ALTER TABLE "nfse_comandos" ADD COLUMN "ultimo_codigo" text;--> statement-breakpoint
ALTER TABLE "nfse_emissoes" ADD COLUMN "danfse_key" text;--> statement-breakpoint
ALTER TABLE "nfse_emissoes" ADD COLUMN "projecao_estado" varchar(20) DEFAULT 'NAO_APLICAVEL' NOT NULL;--> statement-breakpoint
ALTER TABLE "nfse_emissoes" ADD COLUMN "documento_fiscal_id" uuid;--> statement-breakpoint
ALTER TABLE "nfse_emissor_configuracoes" ADD COLUMN "cancelamento_direto" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "nfse_emissor_configuracoes" ADD COLUMN "orientacao_cancelamento" text;--> statement-breakpoint
ALTER TABLE "nfse_eventos" ADD COLUMN "pedido_xml_key" text;--> statement-breakpoint
ALTER TABLE "nfse_eventos" ADD COLUMN "pedido_xml_hash" varchar(64);--> statement-breakpoint
ALTER TABLE "nfse_emissoes" ADD CONSTRAINT "chk_nfse_emissoes_projecao" CHECK ("nfse_emissoes"."projecao_estado" IN ('NAO_APLICAVEL', 'PENDENTE', 'CONCLUIDA', 'CONFLITO'));