import {
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import { timingSafeEqual } from 'crypto';
import { StorageCleanupService } from '../storage/storage-cleanup.service';
import { FiscalCronService } from '../fiscal/services/fiscal-cron.service';
import { AppLogger } from '../common/logger.service';
import { RateLimitService } from '../common/rate-limit.service';
import { CrmService } from '../crm/crm.service';
import { getBahiaDate } from '../common/document-status';
import { FinanceiroFaturasService } from '../financeiro/services/financeiro-faturas.service';
import { NfseWorkerService } from '../nfse/nfse-worker.service';

@ApiTags('Cron')
@Controller('cron')
export class CronController {
  constructor(
    private readonly cleanupService: StorageCleanupService,
    private readonly fiscalCron: FiscalCronService,
    private readonly configService: ConfigService,
    private readonly logger: AppLogger,
    private readonly rateLimit: RateLimitService,
    private readonly crmService: CrmService,
    private readonly financeiroFaturas: FinanceiroFaturasService,
    private readonly nfseWorker: NfseWorkerService,
  ) {}

  @Get('storage-cleanup')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Rotina de limpeza de storage (cron)',
    description:
      'Endpoint chamado por cron job externo para executar limpeza de arquivos órfãos. Requer header Authorization com Bearer token (CRON_SECRET).',
  })
  @ApiHeader({
    name: 'authorization',
    required: true,
    description: 'Bearer <CRON_SECRET>',
  })
  @ApiResponse({ status: 200, description: 'Limpeza executada com sucesso.' })
  @ApiResponse({ status: 401, description: 'Token inválido ou ausente.' })
  async runStorageCleanup(@Headers('authorization') authHeader: string) {
    const secret = this.configService.get<string>('CRON_SECRET');
    if (!secret) {
      this.logger.warn('cron_not_configured', { operation: 'storage_cleanup' });
      return {
        code: 'CRON_NOT_CONFIGURED',
        message: 'Rotina não configurada.',
      };
    }

    if (!this.hasValidAuthorization(authHeader, secret)) {
      throw new UnauthorizedException('Não autorizado.');
    }

    const requestId = this.logger.generateRequestId();
    try {
      const summary = await this.cleanupService.processJobs(undefined, {
        requestId,
        trigger: 'cron',
      });
      return { success: true, ...summary };
    } finally {
      try {
        const deleted = await this.rateLimit.cleanupExpired();
        this.logger.info('rate_limit_cleanup_completed', {
          operation: 'rate_limit_cleanup',
          requestId,
          deleted,
        });
      } catch (error) {
        this.logger.error('rate_limit_cleanup_failed', error, {
          operation: 'rate_limit_cleanup',
          requestId,
        });
      }
    }
  }

  @Get('nfse')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Processamento e recuperação da emissão de NFS-e (cron)',
    description:
      'Chamado por cron externo a cada minuto. Processa comandos pendentes, reconsulta resultados incertos e projeta notas de produção na escrituração. Requer Bearer <CRON_SECRET>.',
  })
  @ApiHeader({
    name: 'authorization',
    required: true,
    description: 'Bearer <CRON_SECRET>',
  })
  async runNfse(@Headers('authorization') authHeader: string) {
    const secret = this.configService.get<string>('CRON_SECRET');
    if (!secret) {
      this.logger.warn('cron_not_configured', { operation: 'nfse_worker' });
      return {
        code: 'CRON_NOT_CONFIGURED',
        message: 'Rotina não configurada.',
      };
    }
    if (!this.hasValidAuthorization(authHeader, secret)) {
      throw new UnauthorizedException('Não autorizado.');
    }
    const requestId = this.logger.generateRequestId();
    const resumo = await this.nfseWorker.processar({ requestId });
    return { success: true, ...resumo };
  }

  private hasValidAuthorization(
    authHeader: string | undefined,
    secret: string,
  ): boolean {
    if (!authHeader) return false;
    const received = Buffer.from(authHeader);
    const expected = Buffer.from(`Bearer ${secret}`);
    return (
      received.length === expected.length && timingSafeEqual(received, expected)
    );
  }

  @Get('fiscal-sync')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Sincronização fiscal com SEFAZ (cron)',
    description:
      'Endpoint chamado por cron job externo a cada 24 horas para sincronizar documentos fiscais eletrônicos via Distribuição de DFe. A API respeita o intervalo mínimo da SEFAZ por cliente.',
  })
  @ApiHeader({
    name: 'authorization',
    required: true,
    description: 'Bearer <CRON_SECRET>',
  })
  @ApiResponse({ status: 200, description: 'Sincronização executada.' })
  @ApiResponse({ status: 401, description: 'Token inválido ou ausente.' })
  async runFiscalSync(@Headers('authorization') authHeader: string) {
    const secret = this.configService.get<string>('CRON_SECRET');
    if (!secret) {
      this.logger.warn('cron_not_configured', { operation: 'fiscal_sync' });
      return {
        code: 'CRON_NOT_CONFIGURED',
        message: 'Rotina não configurada.',
      };
    }

    if (!this.hasValidAuthorization(authHeader, secret)) {
      throw new UnauthorizedException('Não autorizado.');
    }

    this.logger.info('fiscal_cron_triggered', { operation: 'fiscal_sync' });
    const resultado = await this.fiscalCron.executarSincronizacao();
    return resultado;
  }

  @Get('crm-overdue-notices')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Aviso mensal de obrigações vencidas (cron)',
    description:
      'Executado no dia 1 de cada mês. Envia a cada cliente ativo com obrigações vencidas o e-mail orientando a informar os pagamentos.',
  })
  @ApiHeader({
    name: 'authorization',
    required: true,
    description: 'Bearer <CRON_SECRET>',
  })
  @ApiResponse({ status: 200, description: 'Varredura executada.' })
  @ApiResponse({ status: 401, description: 'Token inválido ou ausente.' })
  async runCrmOverdueNotices(@Headers('authorization') authHeader: string) {
    const secret = this.configService.get<string>('CRON_SECRET');
    if (!secret) {
      this.logger.warn('cron_not_configured', {
        operation: 'crm_overdue_monthly',
      });
      return {
        code: 'CRON_NOT_CONFIGURED',
        message: 'Rotina não configurada.',
      };
    }

    if (!this.hasValidAuthorization(authHeader, secret)) {
      throw new UnauthorizedException('Não autorizado.');
    }

    // Uma única execução por mês civil (fuso de Bahia): a chave inclui o mês
    // (AAAA-MM). Chamadas repetidas no mesmo mês, por retry ou uso indevido do
    // segredo, recebem 429 e não reenviam e-mails.
    await this.rateLimit.consume({
      key: `cron:crm-overdue-notices:${getBahiaDate().slice(0, 7)}`,
      limit: 1,
      windowMs: 35 * 24 * 60 * 60 * 1000,
    });

    const summary = await this.crmService.enviarAvisosMensaisObrigacoesVencidas(
      { requestId: this.logger.generateRequestId() },
    );
    return { success: true, ...summary };
  }
  @Get('financeiro-rotina-mensal')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Rotina financeira diária (cron)',
    description:
      'Marca como VENCIDA as faturas em aberto com vencimento passado e pré-gera as faturas da competência corrente dos contratos cujo dia de fechamento é hoje. Ambas as operações são idempotentes.',
  })
  @ApiHeader({
    name: 'authorization',
    required: true,
    description: 'Bearer <CRON_SECRET>',
  })
  @ApiResponse({ status: 200, description: 'Rotina executada.' })
  @ApiResponse({ status: 401, description: 'Token inválido ou ausente.' })
  async runFinanceiroRotina(@Headers('authorization') authHeader: string) {
    const secret = this.configService.get<string>('CRON_SECRET');
    if (!secret) {
      this.logger.warn('cron_not_configured', {
        operation: 'financeiro_rotina_mensal',
      });
      return {
        code: 'CRON_NOT_CONFIGURED',
        message: 'Rotina não configurada.',
      };
    }
    if (!this.hasValidAuthorization(authHeader, secret)) {
      throw new UnauthorizedException('Não autorizado.');
    }
    const requestId = this.logger.generateRequestId();
    const hoje = getBahiaDate();
    const faturasVencidas =
      await this.financeiroFaturas.marcarFaturasVencidas(hoje);
    const fechamento = await this.financeiroFaturas.gerarFaturasFechamentoDoDia(
      hoje,
      requestId,
    );
    this.logger.info('financeiro_rotina_mensal_concluida', {
      requestId,
      operation: 'financeiro_rotina_mensal',
      faturasVencidas,
      faturasGeradas: fechamento.totalGeradas,
    });
    return { success: true, faturasVencidas, fechamento };
  }
}
