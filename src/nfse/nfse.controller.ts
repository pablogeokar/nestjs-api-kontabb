import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Res,
  Headers,
  BadRequestException,
  UnprocessableEntityException,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '../auth/auth.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import type { CurrentUser as CurrentUserType } from '../common/types';
import { NfseAcessoService } from './nfse-acesso.service';
import { NfseContextoService } from './nfse-contexto.service';
import { NfseRascunhoService } from './nfse-rascunho.service';
import { AtualizarRascunhoDto, SalvarRascunhoDto } from './nfse-rascunho.dto';
import { parsePaginationParams } from '../common/pagination';
import { RateLimitService } from '../common/rate-limit.service';
import { AppLogger } from '../common/logger.service';
import { NfseEmissaoService } from './nfse-emissao.service';
import { NfseDocumentoService } from './nfse-documento.service';
import { NfseWorkerService } from './nfse-worker.service';
import { CancelarNfseDto, EmitirNfseDto } from './nfse-rascunho.dto';
import { ambienteDaImplantacao } from './nfse.constants';
import { NfseTomadoresService } from './nfse-tomadores.service';

const UUID = new ParseUUIDPipe({ version: '4' });

function chaveIdempotencia(valor: string | undefined): string {
  if (!valor || !/^[A-Za-z0-9_-]{8,100}$/.test(valor)) {
    throw new BadRequestException({
      code: 'NFSE_IDEMPOTENCIA_AUSENTE',
      message: 'Envie o cabeçalho Idempotency-Key (8 a 100 caracteres).',
    });
  }
  return valor;
}

function enviarArquivo(
  res: Response,
  arquivo: { nome: string; dados: Buffer },
  tipo: string,
) {
  res.setHeader('Content-Type', tipo);
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${arquivo.nome.replace(/[^A-Za-z0-9._-]/g, '_')}"`,
  );
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.send(arquivo.dados);
}

@ApiTags('Cliente NFS-e')
@ApiBearerAuth('session-token')
@Controller('cliente/nfse')
@UseGuards(AuthGuard)
export class NfseController {
  constructor(
    private readonly acesso: NfseAcessoService,
    private readonly contexto: NfseContextoService,
    private readonly rascunhos: NfseRascunhoService,
    private readonly emissao: NfseEmissaoService,
    private readonly documentos: NfseDocumentoService,
    private readonly worker: NfseWorkerService,
    private readonly rateLimit: RateLimitService,
    private readonly logger: AppLogger,
    private readonly tomadores: NfseTomadoresService,
  ) {}

  /** Dispara o worker sem bloquear a resposta; o cron recupera falhas. */
  private disparar(comandoId: string) {
    setImmediate(() => {
      this.worker
        .processar({ comandoIds: [comandoId] })
        .catch((error: unknown) =>
          this.logger.error('nfse_disparo_falhou', error, {
            operation: 'nfse_worker',
            entityType: 'NFSE_COMANDO',
            entityId: comandoId,
          }),
        );
    });
  }

  private async limitar(acao: string, clienteId: string, userId: string) {
    await this.rateLimit.consume({
      key: `nfse:${acao}:empresa:${clienteId}`,
      limit: 30,
      windowMs: 60_000,
    });
    await this.rateLimit.consume({
      key: `nfse:${acao}:usuario:${userId}`,
      limit: 20,
      windowMs: 60_000,
    });
  }

  private exigirConfirmacaoReal(confirmado: boolean | undefined) {
    if (ambienteDaImplantacao() === 'PRODUCAO' && confirmado !== true) {
      throw new UnprocessableEntityException({
        code: 'NFSE_CONFIRMACAO_REAL_AUSENTE',
        message: 'Confirme que esta operação tem efeito fiscal real.',
      });
    }
  }

  @Get('contexto')
  @ApiOperation({
    summary: 'Contexto e prontidão do módulo de NFS-e',
    description:
      'Ambiente fiscal, estado de prontidão e pendências. Sem segredos de certificado.',
  })
  async getContexto(@CurrentUser() user: CurrentUserType) {
    const { clienteId } = await this.acesso.autorizar(user);
    return this.contexto.obter(clienteId);
  }

  @Get()
  @ApiOperation({ summary: 'Lista paginada de NFS-e da empresa' })
  async listar(
    @CurrentUser() user: CurrentUserType,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    @Query('estado') estado?: string,
    @Query('competencia') competencia?: string,
  ) {
    const { clienteId } = await this.acesso.autorizar(user);
    return this.rascunhos.listar(
      clienteId,
      parsePaginationParams({ page, pageSize }),
      {
        estado: estado || undefined,
        competencia: /^\d{4}-\d{2}-\d{2}$/.test(competencia ?? '')
          ? competencia
          : undefined,
      },
    );
  }

  @Post('rascunhos')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Criar rascunho de NFS-e' })
  async criar(
    @CurrentUser() user: CurrentUserType,
    @Body() dto: SalvarRascunhoDto,
  ) {
    const { clienteId } = await this.acesso.autorizar(user);
    return this.rascunhos.criar(clienteId, dto, user.id);
  }

  @Patch('rascunhos/:id')
  @ApiOperation({ summary: 'Editar rascunho (controle de revisão)' })
  async atualizar(
    @CurrentUser() user: CurrentUserType,
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @Body() dto: AtualizarRascunhoDto,
  ) {
    const { clienteId } = await this.acesso.autorizar(user);
    return this.rascunhos.atualizar(clienteId, id, dto);
  }

  @Get('tomadores')
  @ApiOperation({
    summary: 'Tomadores já usados pela empresa',
    description:
      'Histórico da própria empresa, filtrado por nome ou início do CPF/CNPJ.',
  })
  async listarTomadores(
    @CurrentUser() user: CurrentUserType,
    @Query('busca') busca?: string,
  ) {
    const { clienteId } = await this.acesso.autorizar(user);
    return this.tomadores.listarHistorico(clienteId, busca);
  }
  @Get('tomadores/:documento')
  @ApiOperation({
    summary: 'Consultar tomador por CPF/CNPJ',
    description:
      'Procura no histórico da empresa, depois no cadastro do Kontabb (somente o nome) e, para CNPJ, na consulta externa.',
  })
  async consultarTomador(
    @CurrentUser() user: CurrentUserType,
    @Param('documento') documento: string,
  ) {
    const { clienteId } = await this.acesso.autorizar(user);
    return this.tomadores.consultarDocumento(
      clienteId,
      user.id,
      documento,
      this.logger.generateRequestId(),
    );
  }
  @Get(':id')
  @ApiOperation({ summary: 'Detalhe de uma NFS-e da empresa' })
  async obter(
    @CurrentUser() user: CurrentUserType,
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
  ) {
    const { clienteId } = await this.acesso.autorizar(user);
    return this.documentos.detalhe(clienteId, id);
  }

  @Post(':id/validar')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Pré-validar rascunho (sem efeitos)' })
  async validar(
    @CurrentUser() user: CurrentUserType,
    @Param('id', UUID) id: string,
  ) {
    const { clienteId } = await this.acesso.autorizar(user);
    return this.emissao.validar(clienteId, id);
  }

  @Post(':id/emitir')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Confirmar e emitir (comando durável, idempotente)',
  })
  async emitir(
    @CurrentUser() user: CurrentUserType,
    @Param('id', UUID) id: string,
    @Headers('idempotency-key') chave: string | undefined,
    @Body() dto: EmitirNfseDto,
  ) {
    const { clienteId } = await this.acesso.autorizar(user);
    const idempotencia = chaveIdempotencia(chave);
    this.exigirConfirmacaoReal(dto.confirmo_operacao_real);
    await this.limitar('emitir', clienteId, user.id);
    const r = await this.emissao.confirmar(
      clienteId,
      id,
      dto.revisao,
      idempotencia,
      user.id,
      dto.confirmo_operacao_real === true,
    );
    if (!r.repetida) this.disparar(r.comandoId);
    return {
      id: r.id,
      estado: r.estado,
      operacao_id: r.comandoId,
      repetida: r.repetida,
    };
  }

  @Post(':id/cancelar')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({ summary: 'Solicitar cancelamento (evento e101101)' })
  async cancelar(
    @CurrentUser() user: CurrentUserType,
    @Param('id', UUID) id: string,
    @Headers('idempotency-key') chave: string | undefined,
    @Body() dto: CancelarNfseDto,
  ) {
    const { clienteId } = await this.acesso.autorizar(user);
    const idempotencia = chaveIdempotencia(chave);
    this.exigirConfirmacaoReal(dto.confirmo_operacao_real);
    await this.limitar('cancelar', clienteId, user.id);
    const r = await this.documentos.solicitarCancelamento(
      clienteId,
      id,
      {
        motivoCodigo: dto.motivo_codigo,
        motivo: dto.motivo,
        chaveIdempotencia: idempotencia,
        confirmacaoReal: dto.confirmo_operacao_real === true,
      },
      user.id,
    );
    if (!r.repetida) this.disparar(r.comandoId);
    return {
      id: r.id,
      estado: 'CANCELAMENTO_EM_ANDAMENTO',
      operacao_id: r.comandoId,
      repetida: r.repetida,
    };
  }

  @Post(':id/novo-rascunho')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Corrigir rejeição em novo rascunho derivado' })
  async novoRascunho(
    @CurrentUser() user: CurrentUserType,
    @Param('id', UUID) id: string,
  ) {
    const { clienteId } = await this.acesso.autorizar(user);
    return this.documentos.novoRascunho(clienteId, id, user.id);
  }

  @Get(':id/xml')
  @ApiOperation({ summary: 'XML original da NFS-e autorizada' })
  async xml(
    @CurrentUser() user: CurrentUserType,
    @Param('id', UUID) id: string,
    @Res() res: Response,
  ) {
    const { clienteId } = await this.acesso.autorizar(user);
    enviarArquivo(
      res,
      await this.documentos.xmlNfse(clienteId, id),
      'application/xml',
    );
  }

  @Get(':id/danfse')
  @ApiOperation({ summary: 'DANFSe gerado do XML autorizado' })
  async danfse(
    @CurrentUser() user: CurrentUserType,
    @Param('id', UUID) id: string,
    @Res() res: Response,
  ) {
    const { clienteId } = await this.acesso.autorizar(user);
    enviarArquivo(
      res,
      await this.documentos.danfse(clienteId, id),
      'application/pdf',
    );
  }

  @Get(':id/eventos/:eventoId/xml')
  @ApiOperation({ summary: 'XML de evento oficial' })
  async xmlEvento(
    @CurrentUser() user: CurrentUserType,
    @Param('id', UUID) id: string,
    @Param('eventoId', UUID) eventoId: string,
    @Res() res: Response,
  ) {
    const { clienteId } = await this.acesso.autorizar(user);
    enviarArquivo(
      res,
      await this.documentos.xmlEvento(clienteId, id, eventoId),
      'application/xml',
    );
  }
}
