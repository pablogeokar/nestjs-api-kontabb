ALTER TABLE "nfse_emissor_configuracoes" ADD COLUMN "regime_apuracao_sn" smallint;--> statement-breakpoint
ALTER TABLE "nfse_servicos" ADD COLUMN "ibscbs_cst" varchar(3);--> statement-breakpoint
ALTER TABLE "nfse_servicos" ADD COLUMN "ibscbs_class_trib" varchar(6);--> statement-breakpoint
ALTER TABLE "nfse_servicos" ADD COLUMN "ibscbs_ind_op" varchar(6);--> statement-breakpoint
ALTER TABLE "nfse_emissor_configuracoes" ADD CONSTRAINT "chk_nfse_emissor_cfg_reg_ap_sn" CHECK ("nfse_emissor_configuracoes"."regime_apuracao_sn" IS NULL OR "nfse_emissor_configuracoes"."regime_apuracao_sn" BETWEEN 1 AND 3);--> statement-breakpoint
ALTER TABLE "nfse_servicos" ADD CONSTRAINT "chk_nfse_servicos_ibscbs" CHECK (("nfse_servicos"."ibscbs_cst" IS NULL OR "nfse_servicos"."ibscbs_cst" ~ '^[0-9]{3}$') AND ("nfse_servicos"."ibscbs_class_trib" IS NULL OR "nfse_servicos"."ibscbs_class_trib" ~ '^[0-9]{6}$') AND ("nfse_servicos"."ibscbs_ind_op" IS NULL OR "nfse_servicos"."ibscbs_ind_op" ~ '^[0-9]{6}$'));