ALTER TABLE "convites_seguranca" ADD CONSTRAINT "uq_convites_seguranca_id_user" UNIQUE("id","user_id");--> statement-breakpoint
ALTER TABLE "desafios_autenticacao" DROP CONSTRAINT "desafios_autenticacao_convite_id_convites_seguranca_id_fk";
--> statement-breakpoint
ALTER TABLE "solicitacoes_navegador" DROP CONSTRAINT "fk_solicitacoes_navegador_navegador";
--> statement-breakpoint
ALTER TABLE "desafios_autenticacao" ADD CONSTRAINT "fk_desafios_autenticacao_convite_titular" FOREIGN KEY ("convite_id","user_id") REFERENCES "public"."convites_seguranca"("id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "solicitacoes_navegador" ADD CONSTRAINT "fk_solicitacoes_navegador_navegador" FOREIGN KEY ("navegador_id","user_id") REFERENCES "public"."navegadores_autorizados"("id","user_id") ON DELETE no action ON UPDATE no action;
