import { Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { DatabaseService } from '../database/database.service';
import { clientes, user } from '../database/schema';
import { AppLogger } from '../common/logger.service';
import { RateLimitService } from '../common/rate-limit.service';
import { MailService } from '../mail/mail.service';

export type TipoAvisoTitular =
  'NAVEGADOR_REVOGADO' | 'TOTP_ATIVADO' | 'SEGURANCA_REINICIADA' | 'NAO_FUI_EU';

const AVISOS_TITULAR: Record<
  TipoAvisoTitular,
  { assunto: string; texto: string }
> = {
  NAVEGADOR_REVOGADO: {
    assunto: 'Navegador revogado',
    texto: 'Um navegador autorizado da sua conta no Kontabb foi revogado.',
  },
  TOTP_ATIVADO: {
    assunto: 'Autenticador ativado',
    texto: 'O aplicativo autenticador foi ativado na sua conta no Kontabb.',
  },
  NAO_FUI_EU: {
    assunto: 'Navegador revogado a seu pedido',
    texto:
      'Você informou que não reconhece o cadastro de um navegador. Ele foi revogado e suas sessões nele foram encerradas. Se quiser, altere sua senha.',
  },
  SEGURANCA_REINICIADA: {
    assunto: 'Segurança da conta redefinida',
    texto:
      'Um administrador do escritório redefiniu a proteção da sua conta no Kontabb: o autenticador, os navegadores autorizados e os códigos de recuperação foram removidos e você precisará entrar novamente.',
  },
};

/**
 * Avisos por e-mail, depois do commit e em melhor esforço: falha só é
 * registrada (com ids). O corpo é texto fixo, sem códigos, convites ou tokens.
 */
@Injectable()
export class StaffAvisosService {
  constructor(
    private readonly database: DatabaseService,
    private readonly mail: MailService,
    private readonly rateLimit: RateLimitService,
    private readonly logger: AppLogger,
  ) {}

  /** Dispara sem esperar: nunca atrasa nem derruba a resposta. */
  avisarTitular(userId: string, tipo: TipoAvisoTitular): void {
    void this.executar('aviso_titular', userId, async () => {
      const email = await this.emailDoTitular(userId);
      if (!email) return;
      const aviso = AVISOS_TITULAR[tipo];
      await this.mail.sendSecurityNoticeEmail({ to: email, ...aviso });
    });
  }

  /**
   * E-mail do titular: staff usa `user.email`; CLIENTE usa o e-mail real em
   * `clientes.emails[0]` (`user.email` é <cnpj>@kontabb.local). Cliente
   * suspenso ou sem e-mail não recebe.
   */
  async emailDoTitular(userId: string): Promise<string | null> {
    const [titular] = await this.database.db
      .select({ email: user.email, role: user.role })
      .from(user)
      .where(eq(user.id, userId))
      .limit(1);
    if (!titular) return null;
    if (titular.role !== 'CLIENTE') return titular.email;
    const [empresa] = await this.database.db
      .select({ emails: clientes.emails, suspenso: clientes.suspenso })
      .from(clientes)
      .where(eq(clientes.userId, userId))
      .limit(1);
    if (!empresa || empresa.suspenso) return null;
    return empresa.emails[0]?.trim() || null;
  }

  /**
   * Navegador cadastrado: e-mail com os dados e o link "não fui eu". Em
   * melhor esforço, depois do commit; o token nunca vai a log nem auditoria.
   */
  avisarNavegadorCadastrado(dados: {
    userId: string;
    nomeNavegador: string;
    quando: Date;
    ip: string | null;
    userAgent: string | null;
    token: string;
  }): void {
    void this.executar('aviso_navegador_cadastrado', dados.userId, async () => {
      const email = await this.emailDoTitular(dados.userId);
      if (!email) return;
      await this.mail.sendNovoNavegadorEmail({
        to: email,
        nomeNavegador: dados.nomeNavegador,
        quando: dados.quando,
        ip: dados.ip,
        userAgent: dados.userAgent,
        token: dados.token,
      });
    });
  }

  /** "Não fui eu" confirmado: avisa todos os ADMIN (texto fixo, sem dados da conta). */
  avisarAdminsNaoFuiEu(userId: string): void {
    void this.executar('aviso_nao_fui_eu_admins', userId, async () => {
      const admins = await this.database.db
        .select({ email: user.email })
        .from(user)
        .where(eq(user.role, 'ADMIN'));
      await this.mail.sendSecurityNoticeEmail({
        to: admins.map((admin) => admin.email),
        assunto: 'Cadastro de navegador contestado',
        texto:
          'Um titular informou que não reconhece o cadastro de um navegador. O navegador foi revogado; confira os navegadores e os eventos de segurança no painel do Kontabb.',
      });
    });
  }

  /** Nova solicitação: todos os ADMIN, com limite por conta solicitante. */
  avisarAdminsSolicitacao(userId: string): void {
    void this.executar('aviso_solicitacao', userId, async () => {
      await this.rateLimit.consume({
        key: `aviso-solicitacao:${userId}`,
        limit: 3,
        windowMs: 60 * 60 * 1000,
      });
      const admins = await this.database.db
        .select({ email: user.email })
        .from(user)
        .where(eq(user.role, 'ADMIN'));
      await this.mail.sendSecurityNoticeEmail({
        to: admins.map((admin) => admin.email),
        assunto: 'Nova solicitação de navegador',
        texto:
          'Há uma nova solicitação de autorização de navegador aguardando aprovação no Kontabb.',
      });
    });
  }

  private async executar(
    evento: string,
    userId: string,
    acao: () => Promise<void>,
  ): Promise<void> {
    try {
      await acao();
    } catch (error) {
      this.logger.error(`${evento}_falhou`, error, { userId });
    }
  }
}
