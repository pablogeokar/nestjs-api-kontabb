import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, eq, isNull } from 'drizzle-orm';
import { DatabaseService } from '../database/database.service';
import { convitesSeguranca } from '../database/schema';
import { RateLimitService } from '../common/rate-limit.service';
import { MailService } from '../mail/mail.service';
import { AuthService } from './auth.service';
import { DesafiosAutenticacaoService } from './desafios-autenticacao.service';
import { generateInviteCode, sha256Hex } from './security-tokens';
import { auditarSeguranca } from './staff-audit';
import { StaffSecurityService } from './staff-security.service';
import { erroHttp } from './staff-errors';
import {
  indisponivel,
  OPERADOR_INICIAL,
  primeiroAdminDisponivel,
  vinculoInicial,
} from './primeiro-admin';

@Injectable()
export class PrimeiroAdminService {
  constructor(
    private readonly database: DatabaseService,
    private readonly auth: AuthService,
    private readonly security: StaffSecurityService,
    private readonly desafios: DesafiosAutenticacaoService,
    private readonly mail: MailService,
    private readonly limites: RateLimitService,
    private readonly config: ConfigService,
  ) {}

  disponivel() {
    return primeiroAdminDisponivel(this.database.db);
  }

  async enviar(ator: { id: string; email: string }, senha: string) {
    if (!(await this.disponivel())) throw indisponivel();
    if (
      (this.config.get<string>('STAFF_TOTP_ENCRYPTION_KEY')?.length ?? 0) < 32
    )
      throw erroHttp(409, 'TOTP_NAO_CONFIGURADO', 'Autenticador indisponível.');
    await this.limites.consume({
      key: `auth-login:${ator.email.toLowerCase()}`,
      limit: 5,
      windowMs: 60000,
    });
    const admin = await this.auth.authenticateUser(ator.email, senha);
    if (!admin || admin.id !== ator.id || admin.role !== 'ADMIN')
      throw erroHttp(400, 'SENHA_INVALIDA', 'Senha inválida.');
    await this.limites.consume({
      key: `primeiro-admin-min:${admin.id}`,
      limit: 1,
      windowMs: 60000,
    });
    await this.limites.consume({
      key: `primeiro-admin-hora:${admin.id}`,
      limit: 5,
      windowMs: 3600000,
    });
    const codigo = generateInviteCode();
    const desafio = await this.database.db.transaction(async (tx) => {
      const seg = await this.security.travar(tx, admin.id);
      if (!seg || seg.totpAtivadoEm || !(await primeiroAdminDisponivel(tx)))
        throw indisponivel();
      const desafio = await this.desafios.criar(
        admin.id,
        seg.versaoSeguranca,
        'LOGIN_STAFF',
        tx,
      );
      await tx
        .update(convitesSeguranca)
        .set({ consumidoEm: new Date() })
        .where(
          and(
            eq(convitesSeguranca.userId, admin.id),
            eq(convitesSeguranca.operador, OPERADOR_INICIAL),
            isNull(convitesSeguranca.consumidoEm),
          ),
        );
      const [convite] = await tx
        .insert(convitesSeguranca)
        .values({
          userId: admin.id,
          finalidade: 'ATIVACAO_TOTP',
          segredoHash: sha256Hex(codigo),
          expiraEm: desafio.expiraEm,
          operador: OPERADOR_INICIAL,
          justificativa: vinculoInicial(desafio.id, admin.email),
        })
        .returning({ id: convitesSeguranca.id });
      await auditarSeguranca(tx, {
        atorUserId: admin.id,
        acao: 'CONVITE_SEGURANCA_EMITIDO',
        entidadeTipo: 'usuario',
        entidadeId: admin.id,
        dados: { conviteId: convite.id, operador: OPERADOR_INICIAL },
      });
      return desafio;
    });
    const enviado = await this.mail
      .sendSecurityNoticeEmail({
        to: admin.email,
        assunto: 'Ative a segurança da sua conta de administrador',
        texto: [
          `Seu código de ativação é ${codigo}. Ele vale por 5 minutos. Não compartilhe este código.`,
          '1. Volte à janela de Usuários em que você pediu o e-mail. Digite o código e clique em Continuar.',
          '2. No celular, abra um aplicativo autenticador, como Google Authenticator ou Microsoft Authenticator. Adicione uma conta e leia o QR Code exibido pelo Kontabb.',
          '3. Digite os 6 dígitos do aplicativo e confirme o cadastro do navegador em um computador de confiança.',
          '4. Depois da ativação, abra Usuários para convidar outros administradores e colaboradores.',
          'Se o prazo terminar, solicite um novo código em Usuários.',
        ].join('\n\n'),
      })
      .catch(() => false);
    if (!enviado)
      throw erroHttp(
        409,
        'ENVIO_EMAIL_FALHOU',
        'Não foi possível enviar o e-mail.',
      );
    return desafio;
  }
}
