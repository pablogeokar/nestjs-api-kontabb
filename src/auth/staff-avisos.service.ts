import { Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { DatabaseService } from '../database/database.service';
import { user } from '../database/schema';
import { AppLogger } from '../common/logger.service';
import { RateLimitService } from '../common/rate-limit.service';
import { MailService } from '../mail/mail.service';

export type TipoAvisoTitular =
  'NAVEGADOR_CADASTRADO' | 'NAVEGADOR_REVOGADO' | 'TOTP_ATIVADO';

const AVISOS_TITULAR: Record<
  TipoAvisoTitular,
  { assunto: string; texto: string }
> = {
  NAVEGADOR_CADASTRADO: {
    assunto: 'Novo navegador autorizado',
    texto: 'Um novo navegador foi autorizado para a sua conta no Kontabb.',
  },
  NAVEGADOR_REVOGADO: {
    assunto: 'Navegador revogado',
    texto: 'Um navegador autorizado da sua conta no Kontabb foi revogado.',
  },
  TOTP_ATIVADO: {
    assunto: 'Autenticador ativado',
    texto: 'O aplicativo autenticador foi ativado na sua conta no Kontabb.',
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
      const [titular] = await this.database.db
        .select({ email: user.email })
        .from(user)
        .where(eq(user.id, userId))
        .limit(1);
      if (!titular) return;
      const aviso = AVISOS_TITULAR[tipo];
      await this.mail.sendSecurityNoticeEmail({ to: titular.email, ...aviso });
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
