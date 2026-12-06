import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UploadedFile,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor, FilesInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import { AuthGuard } from '../../auth/auth.guard';
import { StaffOnly } from '../../auth/roles.decorator';
import { CurrentUser } from '../../auth/current-user.decorator';
import { AppLogger } from '../../common/logger.service';
import { RateLimitService } from '../../common/rate-limit.service';
import {
  parsePaginationParams,
  buildPaginatedResponse,
} from '../../common/pagination';
import type { CurrentUser as CurrentUserType } from '../../common/types';
import { CertificadoService } from '../services/certificado.service';
import {
  DistribuicaoDfeService,
  isFiscalSyncFailure,
  type FiscalSyncResult,
} from '../services/distribuicao-dfe.service';
import { DanfeService } from '../services/danfe.service';
import { FiscalCronService } from '../services/fiscal-cron.service';
import { ImportacaoXmlFiscalService } from '../services/importacao-xml-fiscal.service';
import { UploadCertificadoDto } from '../dto/upload-certificado.dto';
import { QueryDocumentosFiscaisDto } from '../dto/query-documentos-fiscais.dto';
import { QueryItensFiscaisDto } from '../dto/query-itens-fiscais.dto';
import { QueryCteFiscalDto } from '../dto/query-cte-fiscal.dto';
import { EditarCfopDto } from '../dto/editar-cfop.dto';
import { AdminExcluirMovimentacaoMesDto } from '../dto/excluir-movimentacao-mes.dto';
import { ExclusaoDocumentoFiscalService } from '../services/exclusao-documento-fiscal.service';
import { SincronizarFiscalDto } from '../dto/sincronizar-fiscal.dto';
import { parseFiscalEndDate, parseFiscalStartDate } from '../fiscal-date.util';
import {
  FiscalItensService,
  RESUMO_DOCUMENTAL_PARCIAL_OBSERVACAO,
} from '../services/fiscal-itens.service';
import { FiscalCteService } from '../services/fiscal-cte.service';
import { RegrasFiscaisService } from '../services/regras-fiscais.service';
import { RevisaoCfopService } from '../services/revisao-cfop.service';
import {
  CriarDecisaoFuturaDto,
  ListarDecisoesFuturasDto,
  NovaVersaoDecisaoFuturaDto,
  PausarDecisaoFuturaDto,
  SimularDecisaoFuturaDto,
  AplicarLoteRevisaoCfopDto,
  CorrigirCfopRevisaoDto,
  PreviaLoteRevisaoCfopDto,
  QueryRevisaoCfopDto,
} from '../dto/revisao-cfop.dto';
import { RevisaoCfopLoteService } from '../services/revisao-cfop-lote.service';
import { RevisaoCfopDecisoesService } from '../services/revisao-cfop-decisoes.service';
import { RevisaoCfopReaplicacaoService } from '../services/revisao-cfop-reaplicacao.service';
import { getRequestId, type RequestWithId } from '../../common/request-id';
import { AnalisarListagemChavesDto } from '../dto/analisar-listagem-chaves.dto';
import { ExecutarImportacaoChavesDto } from '../dto/executar-importacao-chaves.dto';
import { ImportacaoChavesFiscalService } from '../services/importacao-chaves-fiscal.service';
import { AdminLivroIssQueryDto } from '../dto/livro-iss.dto';
import { FiscalIssLivroService } from '../services/fiscal-iss-livro.service';

@ApiTags('Fiscal (Admin)')
@ApiBearerAuth('session-token')
@Controller('admin/fiscal')
@UseGuards(AuthGuard)
@StaffOnly()
export class AdminFiscalController {
  constructor(
    private readonly certificadoService: CertificadoService,
    private readonly distribuicaoService: DistribuicaoDfeService,
    private readonly danfeService: DanfeService,
    private readonly cronService: FiscalCronService,
    private readonly logger: AppLogger,
    private readonly configService: ConfigService,
    private readonly importacaoXmlService: ImportacaoXmlFiscalService,
    private readonly rateLimit: RateLimitService,
    private readonly fiscalItensService: FiscalItensService,
    private readonly fiscalCteService: FiscalCteService,
    private readonly regrasFiscaisService: RegrasFiscaisService,
    private readonly importacaoChavesService: ImportacaoChavesFiscalService,
    private readonly fiscalIssLivroService: FiscalIssLivroService,
    private readonly exclusaoDocumento: ExclusaoDocumentoFiscalService,
    private readonly revisaoCfop: RevisaoCfopService,
    private readonly revisaoCfopLote: RevisaoCfopLoteService,
    private readonly decisoesFuturas: RevisaoCfopDecisoesService,
    private readonly reaplicacao: RevisaoCfopReaplicacaoService,
  ) {}

  // ─── Certificados ─────────────────────────────────────────────────────────

  @Post('certificados/upload')
  @HttpCode(HttpStatus.CREATED)
  @UseInterceptors(FileInterceptor('arquivo'))
  @ApiConsumes('multipart/form-data')
  @ApiOperation({
    summary: 'Upload de certificado digital A1',
    description:
      'Envia um certificado A1 (.pfx/.p12) para um cliente específico. O certificado é validado, criptografado e armazenado no R2; qualquer certificado anterior do cliente é excluído e substituído.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        arquivo: { type: 'string', format: 'binary' },
        clienteId: { type: 'string', format: 'uuid' },
        senha: { type: 'string' },
      },
      required: ['arquivo', 'clienteId', 'senha'],
    },
  })
  @ApiResponse({
    status: 201,
    description: 'Certificado cadastrado ou substituído com sucesso.',
  })
  @ApiResponse({
    status: 400,
    description: 'Certificado inválido ou dados inconsistentes.',
  })
  async uploadCertificado(
    @UploadedFile() arquivo: Express.Multer.File,
    @Body() body: UploadCertificadoDto,
    @CurrentUser() user: CurrentUserType,
  ) {
    if (!arquivo) {
      throw new BadRequestException(
        'Arquivo do certificado (.pfx/.p12) é obrigatório.',
      );
    }

    const allowedMimes = ['application/x-pkcs12', 'application/octet-stream'];
    if (!allowedMimes.includes(arquivo.mimetype)) {
      throw new BadRequestException(
        'Tipo de arquivo inválido. Envie um arquivo .pfx ou .p12.',
      );
    }

    const result = await this.certificadoService.uploadCertificado({
      clienteId: body.clienteId,
      pfxBuffer: arquivo.buffer,
      senha: body.senha,
      uploadadoPor: user.id,
    });

    return {
      success: true,
      message: 'Certificado digital cadastrado ou substituído com sucesso.',
      data: result,
    };
  }

  @Get('certificados')
  @ApiOperation({
    summary: 'Listar certificados digitais',
    description:
      'Retorna todos os certificados cadastrados com informações de status e validade. Opcionalmente filtra por clienteId.',
  })
  @ApiResponse({ status: 200, description: 'Lista de certificados.' })
  async listCertificados(@Query('clienteId') clienteId?: string) {
    const certificados =
      await this.certificadoService.listCertificados(clienteId);
    return { data: certificados };
  }

  // ─── Sincronização ────────────────────────────────────────────────────────

  @Post('sincronizar')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Sincronizar documentos fiscais com a SEFAZ',
    description:
      'Força a execução do job de distribuição de DFe. Se clienteId for informado, sincroniza apenas aquele cliente.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        clienteId: {
          type: 'string',
          format: 'uuid',
          description: 'ID do cliente (opcional, se omitido sincroniza todos)',
        },
      },
    },
    required: false,
  })
  @ApiResponse({ status: 200, description: 'Sincronização executada.' })
  async sincronizar(
    @Body() body: SincronizarFiscalDto,
    @CurrentUser() user: CurrentUserType,
    @Req() request: RequestWithId,
  ) {
    const requestId = getRequestId(request);
    const startedAt = Date.now();
    await this.rateLimit.consume({
      key: `fiscal-sync:${user.id}:${body.clienteId ?? 'todos'}`,
      limit: 3,
      windowMs: 5 * 60 * 1000,
    });
    this.logger.info('fiscal_sync_manual_triggered', {
      requestId,
      userId: user.id,
      clienteId: body.clienteId || 'TODOS',
      operation: 'sincronizar_fiscal',
    });

    if (body.clienteId) {
      const nfe = await this.sincronizarTipoSeguro(body.clienteId, 'NFE');
      const cte = await this.sincronizarTipoSeguro(body.clienteId, 'CTE');
      const success = !isFiscalSyncFailure(nfe) && !isFiscalSyncFailure(cte);
      this.logger.info('fiscal_sync_manual_completed', {
        requestId,
        userId: user.id,
        clienteId: body.clienteId,
        operation: 'sincronizar_fiscal',
        result: success ? 'success' : 'partial_failure',
        durationMs: Date.now() - startedAt,
        nfeStatus: nfe.status,
        cteStatus: cte.status,
      });
      return {
        success,
        data: { nfe, cte },
      };
    }

    const resultado = await this.cronService.executarSincronizacao();
    this.logger.info('fiscal_sync_manual_completed', {
      requestId,
      userId: user.id,
      clienteId: 'TODOS',
      operation: 'sincronizar_fiscal',
      result: resultado.success ? 'success' : 'partial_failure',
      durationMs: Date.now() - startedAt,
    });
    return { success: resultado.success, data: resultado };
  }

  @Get('status')
  @ApiOperation({
    summary: 'Estado operacional da sincronização fiscal',
    description:
      'Retorna ambiente, última consulta, próxima consulta e status da SEFAZ sem expor credenciais.',
  })
  async getStatusSincronizacao() {
    const controles = await this.distribuicaoService.getStatusSincronizacao();
    return {
      data: {
        ambiente: this.configService.get<string>('SEFAZ_AMBIENTE'),
        controles,
      },
    };
  }

  // ─── Documentos Fiscais ───────────────────────────────────────────────────

  @Post('documentos/importar-xml')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(
    FilesInterceptor('files', 20, { limits: { fileSize: 10 * 1024 * 1024 } }),
  )
  @ApiConsumes('multipart/form-data')
  @ApiOperation({
    summary: 'Importar XMLs fiscais manualmente',
    description:
      'Identifica NF-e, NFC-e, CT-e e NFS-e WebISS/ABRASF e associa cada XML aos clientes cadastrados encontrados entre seus participantes. XMLs sem utilidade para o sistema são ignorados.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['files'],
      properties: {
        files: {
          type: 'array',
          items: { type: 'string', format: 'binary' },
          description: 'Arquivos XML (máx. 20, 10 MB cada)',
        },
      },
    },
  })
  @ApiResponse({ status: 200, description: 'Resultado da importação em lote.' })
  @ApiResponse({ status: 400, description: 'Nenhum arquivo enviado.' })
  async importarXmls(
    @UploadedFiles() files: Express.Multer.File[],
    @CurrentUser() user: CurrentUserType,
  ) {
    if (!files?.length) {
      throw new BadRequestException('Selecione ao menos um arquivo XML.');
    }

    await this.rateLimit.consume({
      key: `fiscal-xml-import:${user.id}`,
      limit: 60,
      windowMs: 60_000,
    });

    const requestId = this.logger.generateRequestId();
    const result = await this.importacaoXmlService.importar({
      files,
      actorUserId: user.id,
      requestId,
    });
    this.logger.info('fiscal_xml_import_completed', {
      requestId,
      userId: user.id,
      operation: 'importar_xml_fiscal',
      result:
        result.erros > 0
          ? 'PARTIAL_OR_FAILED'
          : result.pendentes_revisao > 0
            ? 'REVIEW_REQUIRED'
            : 'SUCCESS',
      totalArquivos: result.total_arquivos,
      importados: result.importados,
      duplicados: result.duplicados,
      ignorados: result.ignorados,
      erros: result.erros,
      pendentesRevisao: result.pendentes_revisao,
    });

    return {
      success: result.erros === 0 && result.pendentes_revisao === 0,
      partial:
        result.importados > 0 &&
        (result.erros > 0 || result.pendentes_revisao > 0),
      data: result,
    };
  }

  @Delete('documentos/movimentacao')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Excluir a movimentação fiscal importada de um mês',
    description:
      'Remove os documentos importados manualmente (XML) da empresa na competência informada, com itens, escrituração de CT-e e arquivos, para permitir nova importação. Documentos da distribuição SEFAZ são preservados. Recusado se houver fechamento fiscal fechado no mês.',
  })
  @ApiResponse({ status: 200, description: 'Movimentação excluída.' })
  @ApiResponse({ status: 409, description: 'Competência com fechamento.' })
  async excluirMovimentacaoMes(
    @Query() query: AdminExcluirMovimentacaoMesDto,
    @CurrentUser() user: CurrentUserType,
  ) {
    await this.rateLimit.consume({
      key: `fiscal-month-delete:${user.id}`,
      limit: 10,
      windowMs: 60 * 60_000,
    });
    const requestId = this.logger.generateRequestId();
    const data = await this.importacaoXmlService.excluirMovimentacaoMes({
      clienteId: query.clienteId,
      competencia: query.competencia,
      actorUserId: user.id,
      requestId,
    });
    this.logger.info('fiscal_month_delete_completed', {
      requestId,
      userId: user.id,
      clienteId: query.clienteId,
      operation: 'excluir_movimentacao_mes',
      competencia: query.competencia,
      documentosExcluidos: data.documentos_excluidos,
    });
    return { success: true, data };
  }

  @Post('documentos/importar-chaves/preview')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(
    FileInterceptor('arquivo', { limits: { fileSize: 10 * 1024 * 1024 } }),
  )
  @ApiConsumes('multipart/form-data')
  @ApiOperation({
    summary: 'Validar uma listagem de chaves fiscais antes da importação',
  })
  async analisarListagemChaves(
    @UploadedFile() arquivo: Express.Multer.File | undefined,
    @Body() body: AnalisarListagemChavesDto,
    @CurrentUser() user: CurrentUserType,
  ) {
    if (!body.clienteId) {
      throw new BadRequestException('Selecione a empresa da importação.');
    }
    await this.rateLimit.consume({
      key: `fiscal-key-preview:${user.id}`,
      limit: 20,
      windowMs: 5 * 60_000,
    });
    const data = await this.importacaoChavesService.analisar({
      clienteId: body.clienteId,
      chavesTexto: body.chavesTexto,
      arquivo,
    });
    return { success: true, data };
  }

  @Post('documentos/importar-chaves/executar')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Importar documentos fiscais por chaves de acesso' })
  async executarImportacaoChaves(
    @Body() body: ExecutarImportacaoChavesDto,
    @CurrentUser() user: CurrentUserType,
    @Req() request: RequestWithId,
  ) {
    if (!body.clienteId) {
      throw new BadRequestException('Selecione a empresa da importação.');
    }
    await this.rateLimit.consume({
      key: `fiscal-key-import:${user.id}:${body.clienteId}`,
      limit: 3,
      windowMs: 60 * 60_000,
    });
    const data = await this.importacaoChavesService.executar({
      clienteId: body.clienteId,
      chaves: body.chaves,
      forcarReimportacao: body.forcarReimportacao,
      manifestarAutomaticamente: body.manifestarAutomaticamente,
      actorUserId: user.id,
      requestId: getRequestId(request),
    });
    return { success: data.resumo.falhas === 0, data };
  }

  @Get('documentos/clientes')
  @ApiOperation({
    summary: 'Listar clientes disponíveis no módulo fiscal',
    description:
      'Retorna todas as empresas, inclusive sem documentos, com enquadramento e total de documentos.',
  })
  @ApiResponse({
    status: 200,
    description: 'Resumo de documentos fiscais por cliente.',
  })
  async listClientesComDocumentos() {
    const clientes =
      await this.distribuicaoService.listClientesComDocumentosFiscais();
    return { data: clientes };
  }

  @Get('documentos')
  @ApiOperation({
    summary: 'Listar documentos fiscais',
    description:
      'Retorna lista paginada de todos os documentos fiscais com suporte a filtros avançados.',
  })
  @ApiResponse({
    status: 200,
    description: 'Lista paginada de documentos fiscais.',
  })
  async listDocumentos(@Query() query: QueryDocumentosFiscaisDto) {
    const pagination = parsePaginationParams(query);
    const result = await this.distribuicaoService.listDocumentosFiscais({
      clienteId: query.clienteId,
      documentoId: query.documentoId,
      tipoDocumento: query.tipoDocumento,
      excluirTipoDocumento: query.excluirTipoDocumento,
      situacao: query.situacao,
      tipoOperacao: query.tipoOperacao,
      manifestacaoStatus: query.manifestacaoStatus,
      dataInicio: parseFiscalStartDate(query.dataInicio),
      dataFim: parseFiscalEndDate(query.dataFim),
      search: query.search?.trim(),
      revisaoNecessaria: parseOptionalBoolean(query.revisaoNecessaria),
      pagination,
    });
    return {
      ...buildPaginatedResponse(result.data, result.total, pagination),
      resumo: result.resumo,
    };
  }

  @Get('itens')
  @ApiOperation({
    summary: 'Listar itens fiscais',
    description:
      'Consulta itens de NF-e/NFC-e por empresa, documento, CFOP, CST/CSOSN, NCM, produto e período.',
  })
  async listItens(@Query() query: QueryItensFiscaisDto) {
    const pagination = parsePaginationParams(query);
    const result = await this.fiscalItensService.listItens({
      clienteId: query.clienteId,
      documentoId: query.documentoId,
      cfop: query.cfop,
      cfopXml: query.cfopXml,
      tipoOperacao: query.tipoOperacao,
      cst: query.cst,
      cstIcms: query.cstIcms,
      csosnIcms: query.csosnIcms,
      cstPis: query.cstPis,
      cstCofins: query.cstCofins,
      ncm: query.ncm,
      codigoProduto: query.codigoProduto,
      dataInicio: parseFiscalStartDate(query.dataInicio),
      dataFim: parseFiscalEndDate(query.dataFim),
      revisaoNecessaria: parseOptionalBoolean(query.revisaoNecessaria),
      motivoRevisao: query.motivoRevisao,
      pagination,
    });
    return buildPaginatedResponse(result.data, result.total, pagination);
  }

  @Patch('itens/:itemId/cfop')
  @ApiOperation({
    summary: 'Corrigir manualmente o CFOP escriturado de um item',
  })
  async editarCfopItem(
    @Param('itemId', new ParseUUIDPipe({ version: '4' })) itemId: string,
    @Body() body: EditarCfopDto,
    @CurrentUser() user: CurrentUserType,
  ) {
    const data = await this.regrasFiscaisService.editarCfopItem({
      itemId,
      cfop: body.cfop,
      actorUserId: user.id,
      motivo: body.motivo,
    });
    this.logger.info('fiscal_cfop_item_editado', {
      userId: user.id,
      entityType: 'DOCUMENTO_FISCAL_ITEM',
      entityId: itemId,
      operation: 'editar_cfop',
      cfopAnterior: data.cfop_anterior,
      cfopNovo: data.cfop,
      motivo: body.motivo?.trim() || null,
    });
    return { data };
  }

  @Get('revisao-cfop/itens')
  @ApiOperation({
    summary: 'Fila de revisão de CFOP',
    description:
      'Itens correntes de NF-e e NFC-e com pendência de CFOP da empresa, no intervalo de emissão da competência (data de emissão fiscal; sem ela, o dia UTC do timestamp). Uma linha por item, com elegibilidade para correção pela fila, motivo de bloqueio e versão do item.',
  })
  async listarRevisaoCfop(@Query() query: QueryRevisaoCfopDto) {
    const pagination = parsePaginationParams(query);
    const result = await this.revisaoCfop.listar({
      clienteId: query.clienteId,
      competencia: query.competencia,
      dataInicio: query.dataInicio,
      dataFim: query.dataFim,
      filtros: {
        cfopXml: query.cfopXml,
        cfop: query.cfop,
        ncm: query.ncm,
        motivo: query.motivo,
        tipoOperacao: query.tipoOperacao,
        produto: query.produto,
        numeroDocumento: query.numeroDocumento,
        elegibilidade: query.elegibilidade,
        semelhanteA: query.semelhanteA,
        codigoProduto: query.codigoProduto,
        contraparte: query.contraparte,
      },
      pagination,
    });
    return {
      ...buildPaginatedResponse(result.data, result.total, pagination),
      totais: result.totais,
    };
  }
  @Post('revisao-cfop/previa')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Prévia de um lote de revisão de CFOP',
    description:
      'Resolve no servidor o conjunto escolhido (IDs, ou todos os itens dos filtros menos as exclusões), valida cada linha com o CFOP de destino e guarda o plano por 30 minutos. Até 500 itens elegíveis por lote.',
  })
  async previaLoteRevisaoCfop(
    @Body() body: PreviaLoteRevisaoCfopDto,
    @CurrentUser() user: CurrentUserType,
  ) {
    const porGrupos = Boolean(body.grupos?.length);
    if (
      porGrupos
        ? Boolean(body.itemIds?.length)
        : Boolean(body.itemIds?.length) === Boolean(body.filtros)
    )
      throw new BadRequestException(
        'Informe a seleção por itens (itemIds), por filtros ou por produtos (grupos), uma só.',
      );
    const data = await this.revisaoCfopLote.criarPrevia({
      clienteId: body.clienteId,
      competencia: body.competencia,
      dataInicio: body.dataInicio,
      dataFim: body.dataFim,
      cfop: body.cfop,
      justificativa: body.justificativa,
      actorUserId: user.id,
      selecao: porGrupos
        ? {
            tipo: 'GRUPOS',
            grupos: body.grupos!.map((g) => ({
              contraparte: g.contraparte ?? null,
              codigoProduto: g.codigoProduto,
              ncm: g.ncm ?? null,
              cfopXml: g.cfopXml ?? null,
              tipoOperacao: g.tipoOperacao,
            })),
            filtros: { ...body.filtros },
          }
        : body.itemIds?.length
          ? { tipo: 'IDS', itemIds: body.itemIds }
          : {
              tipo: 'FILTROS',
              filtros: { ...body.filtros },
              excluidos: body.excluidos ?? [],
              gruposExcluidos: (body.gruposExcluidos ?? []).map((g) => ({
                contraparte: g.contraparte ?? null,
                codigoProduto: g.codigoProduto,
                ncm: g.ncm ?? null,
                cfopXml: g.cfopXml ?? null,
                tipoOperacao: g.tipoOperacao,
              })),
            },
    });
    // Regras para notas futuras que a confirmação gravaria (opção marcada).
    const regras_futuras = await this.reaplicacao.planejarPrevia(data.id);
    return { data: { ...data, regras_futuras } };
  }
  @Get('revisao-cfop/previa/:previaId')
  @ApiOperation({ summary: 'Página de uma prévia de lote de revisão de CFOP' })
  async obterPreviaLoteRevisaoCfop(
    @Param('previaId', new ParseUUIDPipe({ version: '4' })) previaId: string,
    @Query() query: { page?: string; pageSize?: string },
    @CurrentUser() user: CurrentUserType,
  ) {
    const data = await this.revisaoCfopLote.obterPrevia({
      previaId,
      actorUserId: user.id,
      pagination: parsePaginationParams(query),
    });
    return { data };
  }
  @Post('revisao-cfop/aplicar')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Aplicar um lote de revisão de CFOP',
    description:
      'Grava exatamente os itens elegíveis da prévia, todos ou nenhum. Recusa com 409 se algum item mudou desde a prévia. Repetir com a mesma chave de idempotência devolve o resultado original.',
  })
  async aplicarLoteRevisaoCfop(
    @Body() body: AplicarLoteRevisaoCfopDto,
    @CurrentUser() user: CurrentUserType,
  ) {
    const data = await this.revisaoCfopLote.aplicar({
      previaId: body.previaId,
      chaveIdempotencia: body.chaveIdempotencia,
      actorUserId: user.id,
    });
    // Depois da revisão confirmada: a falha de uma regra não desfaz o lote.
    const regras_futuras = body.reaplicarFuturos
      ? await this.reaplicacao.reaplicarLote({
          loteId: data.protocolo,
          actorUserId: user.id,
        })
      : null;
    this.logger.info('fiscal_revisao_cfop_lote_aplicado', {
      userId: user.id,
      entityType: 'FISCAL_REVISAO_CFOP_LOTE',
      entityId: body.previaId,
      operation: 'revisao_cfop_lote',
      result: data.repetida ? 'replayed' : 'applied',
    });
    return { data: { ...data, regras_futuras } };
  }
  @Get('revisao-cfop/lotes/:loteId/contextos')
  @ApiOperation({
    summary: 'Contextos de um lote aplicado para reaplicação futura',
    description:
      'Agrupa os itens corrigidos do lote por critérios de equivalência. Cada grupo precisa de escolha explícita antes de virar decisão futura.',
  })
  async contextosDoLote(
    @Param('loteId', new ParseUUIDPipe({ version: '4' })) loteId: string,
    @CurrentUser() user: CurrentUserType,
  ) {
    return {
      data: await this.decisoesFuturas.contextosDoLote({
        loteId,
        actorUserId: user.id,
      }),
    };
  }
  @Get('revisao-cfop/decisoes-futuras')
  @ApiOperation({ summary: 'Decisões de CFOP reaplicadas da empresa' })
  async listarDecisoesFuturas(@Query() query: ListarDecisoesFuturasDto) {
    return { data: await this.decisoesFuturas.listar(query.clienteId) };
  }
  @Post('revisao-cfop/decisoes-futuras/simular')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Simular uma decisão futura a partir de um item corrigido',
    description:
      'Mostra critérios, vigência e exemplos históricos que atenderiam à regra. Não grava nada.',
  })
  async simularDecisaoFutura(@Body() body: SimularDecisaoFuturaDto) {
    return { data: await this.decisoesFuturas.simular(body) };
  }
  @Post('revisao-cfop/decisoes-futuras')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Ativar uma decisão futura',
    description:
      'Prospectiva: vale para notas que entrarem a partir da ativação e com emissão fiscal desde `dataInicio`. Justificativa obrigatória.',
  })
  async criarDecisaoFutura(
    @Body() body: CriarDecisaoFuturaDto,
    @CurrentUser() user: CurrentUserType,
  ) {
    return {
      data: await this.decisoesFuturas.criar({ ...body, actorUserId: user.id }),
    };
  }
  @Post('revisao-cfop/decisoes-futuras/:id/pausar')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Pausar uma decisão futura ativa' })
  async pausarDecisaoFutura(
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @Body() body: PausarDecisaoFuturaDto,
    @CurrentUser() user: CurrentUserType,
  ) {
    return {
      data: await this.decisoesFuturas.pausar({
        id,
        clienteId: body.clienteId,
        motivo: body.motivo,
        actorUserId: user.id,
      }),
    };
  }
  @Post('revisao-cfop/decisoes-futuras/:id/nova-versao')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Nova versão de uma decisão futura (reativa uma pausada)',
  })
  async novaVersaoDecisaoFutura(
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @Body() body: NovaVersaoDecisaoFuturaDto,
    @CurrentUser() user: CurrentUserType,
  ) {
    return {
      data: await this.decisoesFuturas.novaVersao({
        id,
        ...body,
        actorUserId: user.id,
      }),
    };
  }
  @Get('revisao-cfop/grupos')
  @ApiOperation({
    summary: 'Fila de revisão de CFOP agrupada por produto do fornecedor',
    description:
      'Uma linha por fornecedor + código do produto + NCM + CFOP do XML + sentido, com quantidade de itens e notas, CFOPs atuais, motivos e bloqueios. Mesmo recorte e filtros de `revisao-cfop/itens`; as notas de um grupo saem de `revisao-cfop/itens` com `codigoProduto`, `contraparte`, `ncm`, `cfopXml` e `tipoOperacao`.',
  })
  async listarGruposRevisaoCfop(@Query() query: QueryRevisaoCfopDto) {
    const pagination = parsePaginationParams(query);
    const result = await this.revisaoCfop.listarGrupos({
      clienteId: query.clienteId,
      competencia: query.competencia,
      dataInicio: query.dataInicio,
      dataFim: query.dataFim,
      filtros: {
        cfopXml: query.cfopXml,
        cfop: query.cfop,
        ncm: query.ncm,
        motivo: query.motivo,
        tipoOperacao: query.tipoOperacao,
        produto: query.produto,
        numeroDocumento: query.numeroDocumento,
        elegibilidade: query.elegibilidade,
        codigoProduto: query.codigoProduto,
        contraparte: query.contraparte,
      },
      pagination,
    });
    return {
      ...buildPaginatedResponse(result.data, result.total, pagination),
      totais: result.totais,
    };
  }
  @Patch('revisao-cfop/itens/:itemId/cfop')
  @ApiOperation({
    summary: 'Corrigir o CFOP de um item pela fila de revisão',
    description:
      'Mesma validação e gravação da edição no detalhe do documento. Recusa com 409 se o item mudou desde a versão exibida, 422 se deixou de ser elegível e 404 se não pertence à empresa ou ao recorte.',
  })
  async corrigirCfopRevisao(
    @Param('itemId', new ParseUUIDPipe({ version: '4' })) itemId: string,
    @Body() body: CorrigirCfopRevisaoDto,
    @CurrentUser() user: CurrentUserType,
  ) {
    const data = await this.revisaoCfop.corrigirItem({
      clienteId: body.clienteId,
      competencia: body.competencia,
      dataInicio: body.dataInicio,
      dataFim: body.dataFim,
      itemId,
      cfop: body.cfop,
      versao: body.versao,
      motivo: body.motivo,
      actorUserId: user.id,
    });
    const regras_futuras = body.reaplicarFuturos
      ? await this.reaplicacao.reaplicarItem({
          clienteId: body.clienteId,
          itemId,
          cfop: data.cfop,
          dataInicio: body.dataInicio,
          actorUserId: user.id,
        })
      : null;
    this.logger.info('fiscal_cfop_item_editado', {
      userId: user.id,
      entityType: 'DOCUMENTO_FISCAL_ITEM',
      entityId: itemId,
      operation: 'revisao_cfop_item',
      cfopAnterior: data.cfop_anterior,
      cfopNovo: data.cfop,
    });
    return { data: { ...data, regras_futuras } };
  }
  @Get('cte')
  @ApiOperation({ summary: 'Listar CT-e e status de escrituração' })
  async listCtes(@Query() query: QueryCteFiscalDto) {
    const pagination = parsePaginationParams(query);
    const result = await this.fiscalCteService.listCtes({
      clienteId: query.clienteId,
      documentoId: query.documentoId,
      escrituravel: parseOptionalBoolean(query.escrituravel),
      revisaoNecessaria: parseOptionalBoolean(query.revisaoNecessaria),
      cfop: query.cfop,
      cst: query.cst,
      dataInicio: parseFiscalStartDate(query.dataInicio),
      dataFim: parseFiscalEndDate(query.dataFim),
      pagination,
    });
    return buildPaginatedResponse(result.data, result.total, pagination);
  }

  @Patch('cte/:documentoId/cfop')
  @ApiOperation({
    summary: 'Corrigir manualmente o CFOP escriturado de um CT-e',
  })
  async editarCfopCte(
    @Param('documentoId', new ParseUUIDPipe({ version: '4' }))
    documentoId: string,
    @Body() body: EditarCfopDto,
    @CurrentUser() user: CurrentUserType,
  ) {
    const data = await this.regrasFiscaisService.editarCfopCte({
      documentoId,
      cfop: body.cfop,
      actorUserId: user.id,
      motivo: body.motivo,
    });
    this.logger.info('fiscal_cfop_cte_editado', {
      userId: user.id,
      entityType: 'DOCUMENTO_FISCAL_CTE',
      entityId: documentoId,
      operation: 'editar_cfop',
      cfopAnterior: data.cfop_anterior,
      cfopNovo: data.cfop,
      motivo: body.motivo?.trim() || null,
    });
    return { data };
  }

  @Get('documentos/:id/itens')
  @ApiOperation({ summary: 'Listar itens de um documento fiscal' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async listItensDocumento(
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @Query() query: QueryItensFiscaisDto,
  ) {
    const pagination = parsePaginationParams(query);
    const result = await this.fiscalItensService.listItens({
      documentoId: id,
      clienteId: query.clienteId,
      cfop: query.cfop,
      cfopXml: query.cfopXml,
      tipoOperacao: query.tipoOperacao,
      cst: query.cst,
      cstIcms: query.cstIcms,
      csosnIcms: query.csosnIcms,
      cstPis: query.cstPis,
      cstCofins: query.cstCofins,
      ncm: query.ncm,
      codigoProduto: query.codigoProduto,
      dataInicio: parseFiscalStartDate(query.dataInicio),
      dataFim: parseFiscalEndDate(query.dataFim),
      revisaoNecessaria: parseOptionalBoolean(query.revisaoNecessaria),
      motivoRevisao: query.motivoRevisao,
      pagination,
    });
    return buildPaginatedResponse(result.data, result.total, pagination);
  }

  @Get('relatorios/c190')
  @ApiOperation({ summary: 'Apuração analítica equivalente ao SPED C190' })
  async getC190(@Query() query: QueryItensFiscaisDto) {
    return this.fiscalItensService.getC190({
      clienteId: query.clienteId,
      documentoId: query.documentoId,
      cfop: query.cfop,
      cfopXml: query.cfopXml,
      tipoOperacao: query.tipoOperacao,
      cst: query.cst,
      ncm: query.ncm,
      dataInicio: parseFiscalStartDate(query.dataInicio),
      dataFim: parseFiscalEndDate(query.dataFim),
    });
  }

  @Get('relatorios/d100')
  @ApiOperation({ summary: 'Registros de CT-e equivalentes ao SPED D100' })
  async getD100(@Query() query: QueryCteFiscalDto) {
    return this.fiscalCteService.getD100({
      clienteId: query.clienteId,
      documentoId: query.documentoId,
      cfop: query.cfop,
      cst: query.cst,
      dataInicio: parseFiscalStartDate(query.dataInicio),
      dataFim: parseFiscalEndDate(query.dataFim),
    });
  }

  @Get('relatorios/d190')
  @ApiOperation({ summary: 'Apuração analítica de CT-e para o SPED D190' })
  async getD190(@Query() query: QueryCteFiscalDto) {
    return this.fiscalCteService.getD190({
      clienteId: query.clienteId,
      documentoId: query.documentoId,
      cfop: query.cfop,
      cst: query.cst,
      dataInicio: parseFiscalStartDate(query.dataInicio),
      dataFim: parseFiscalEndDate(query.dataFim),
    });
  }

  @Get('relatorios/cte/apuracao-icms')
  @ApiOperation({ summary: 'Crédito de ICMS dos fretes tomados' })
  async getApuracaoIcmsFrete(@Query() query: QueryCteFiscalDto) {
    return {
      data: await this.fiscalCteService.getApuracaoFrete({
        clienteId: query.clienteId,
        documentoId: query.documentoId,
        cfop: query.cfop,
        cst: query.cst,
        dataInicio: parseFiscalStartDate(query.dataInicio),
        dataFim: parseFiscalEndDate(query.dataFim),
      }),
    };
  }

  @Get('relatorios/produtos-0200')
  @ApiOperation({ summary: 'Cadastro consolidado de produtos para SPED 0200' })
  async getProdutos0200(@Query() query: QueryItensFiscaisDto) {
    return {
      data: await this.fiscalItensService.getProdutos0200({
        clienteId: query.clienteId,
        cfopXml: query.cfopXml,
        tipoOperacao: query.tipoOperacao,
        codigoProduto: query.codigoProduto,
        ncm: query.ncm,
        dataInicio: parseFiscalStartDate(query.dataInicio),
        dataFim: parseFiscalEndDate(query.dataFim),
      }),
    };
  }

  @Get('relatorios/livros-icms')
  @ApiOperation({ summary: 'Resumo de entradas e saídas por CFOP e alíquota' })
  async getResumoLivros(@Query() query: QueryItensFiscaisDto) {
    const filtros = {
      clienteId: query.clienteId,
      documentoId: query.documentoId,
      cfop: query.cfop,
      cfopXml: query.cfopXml,
      tipoOperacao: query.tipoOperacao,
      cst: query.cst,
      codigoProduto: query.codigoProduto,
      ncm: query.ncm,
      dataInicio: parseFiscalStartDate(query.dataInicio),
      dataFim: parseFiscalEndDate(query.dataFim),
    };
    const filtrosCte = {
      clienteId: query.clienteId,
      documentoId: query.documentoId,
      cfop: query.cfop,
      cst: query.cst,
      dataInicio: filtros.dataInicio,
      dataFim: filtros.dataFim,
    };
    const [data, transportesBlocoD, documentosPeriodo] = await Promise.all([
      this.fiscalItensService.getResumoLivros(filtros),
      this.fiscalCteService.getResumoLivros(filtrosCte),
      this.fiscalItensService.getDocumentosPeriodoLivro(filtros),
    ]);
    const documentosValidados = new Set([
      ...data.map((row) => row.documento_fiscal_id),
      ...transportesBlocoD.map((row) => row.documento_fiscal_id),
    ]);
    return {
      data,
      transportes_bloco_d: transportesBlocoD,
      documentos_pendentes: documentosPeriodo.filter(
        (documento) => !documentosValidados.has(documento.documento_fiscal_id),
      ),
      // Resumo documental por CFOP: parcial em relação ao imposto final (R7.3).
      parcial: true,
      observacao: RESUMO_DOCUMENTAL_PARCIAL_OBSERVACAO,
    };
  }

  @Get('relatorios/livros-iss')
  @ApiOperation({
    summary: 'Livro de serviços prestados e tomados e apuração do ISS',
  })
  async getLivroIss(@Query() query: AdminLivroIssQueryDto) {
    return {
      data: await this.fiscalIssLivroService.obter({
        clienteId: query.clienteId,
        competencia: query.competencia,
        tipoOperacao: query.tipoOperacao,
      }),
    };
  }

  @Get('relatorios/livros-iss/pdf')
  @ApiOperation({ summary: 'Exporta o Livro de ISS em PDF' })
  async getLivroIssPdf(
    @Query() query: AdminLivroIssQueryDto,
    @Res() res: Response,
  ) {
    const buffer = await this.fiscalIssLivroService.gerarPdf({
      clienteId: query.clienteId,
      competencia: query.competencia,
      tipoOperacao: query.tipoOperacao,
    });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `inline; filename="livro-iss-${query.competencia}.pdf"`,
    );
    res.send(buffer);
  }

  @Get('relatorios/apuracao-icms')
  @ApiOperation({ summary: 'Consolidar créditos, débitos e saldo de ICMS' })
  async getApuracaoIcms(@Query() query: QueryItensFiscaisDto) {
    return {
      data: await this.fiscalItensService.getApuracaoIcms({
        clienteId: query.clienteId,
        cfop: query.cfop,
        cfopXml: query.cfopXml,
        tipoOperacao: query.tipoOperacao,
        cst: query.cst,
        ncm: query.ncm,
        dataInicio: parseFiscalStartDate(query.dataInicio),
        dataFim: parseFiscalEndDate(query.dataFim),
      }),
    };
  }

  @Delete('documentos/:id')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Excluir um documento fiscal e o XML correspondente',
    description:
      'Por enquanto, só CT-e em que a empresa não é tomadora nem prestadora. Remove o registro, a escrituração do CT-e e os eventos, e depois o XML e o PDF do armazenamento. Recusado com fechamento fiscal fechado na competência ou vínculo com o CIAP. Restrito à equipe.',
  })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiResponse({ status: 200, description: 'Documento excluído.' })
  @ApiResponse({ status: 404, description: 'Documento não encontrado.' })
  @ApiResponse({ status: 409, description: 'Competência fechada ou CIAP.' })
  @ApiResponse({ status: 422, description: 'Documento não elegível.' })
  async excluirDocumento(
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @CurrentUser() user: CurrentUserType,
  ) {
    await this.rateLimit.consume({
      key: `fiscal-document-delete:${user.id}`,
      limit: 60,
      windowMs: 60 * 60_000,
    });
    return {
      data: await this.exclusaoDocumento.excluir({
        documentoId: id,
        actorUserId: user.id,
        requestId: this.logger.generateRequestId(),
      }),
    };
  }

  @Get('documentos/:id/download-xml')
  @ApiOperation({
    summary: 'Download do XML de um documento fiscal',
    description: 'Retorna URL assinada para download do XML original.',
  })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiResponse({ status: 200, description: 'URL assinada para download.' })
  @ApiResponse({ status: 404, description: 'Documento não encontrado.' })
  async downloadXml(
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
  ) {
    const url = await this.distribuicaoService.getXmlDownloadUrl(id);
    if (!url) throw new NotFoundException('Documento fiscal não encontrado.');
    return { url };
  }

  @Post('documentos/:id/buscar-xml')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Buscar o XML completo de uma NF-e resumida',
    description:
      'Registra a Ciência da Operação, se necessário, e consulta a SEFAZ pela chave do documento.',
  })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiResponse({ status: 200, description: 'Consulta executada.' })
  @ApiResponse({ status: 404, description: 'Documento não encontrado.' })
  async buscarXmlCompleto(
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
  ) {
    const resultado =
      await this.distribuicaoService.buscarXmlCompletoDoDocumento({
        documentoId: id,
      });
    return {
      success: true,
      xml_status: resultado.xmlStatus,
      ciencia_registrada: resultado.cienciaRegistrada,
      message:
        resultado.xmlStatus === 'OBTIDO'
          ? 'XML completo obtido com sucesso.'
          : 'A SEFAZ ainda não liberou o XML completo. O sistema tentará novamente nas próximas sincronizações.',
    };
  }

  @Get('documentos/:id/danfe')
  @ApiOperation({
    summary: 'Visualizar documento auxiliar (PDF)',
    description:
      'Gera DANFE, DACTE ou espelho da NFS-e em PDF a partir do XML e transmite o arquivo em memória.',
  })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiResponse({
    status: 200,
    description: 'PDF do documento auxiliar.',
  })
  @ApiResponse({ status: 404, description: 'Documento não encontrado.' })
  async getDanfe(
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @Res() res: Response,
  ) {
    const { buffer, contentType } = await this.danfeService.getDanfePdf(id);
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Length', buffer.length);
    res.setHeader('Content-Disposition', `inline; filename="${id}.pdf"`);
    res.end(buffer);
  }

  // ─── Dashboard ────────────────────────────────────────────────────────────

  @Get('dashboard')
  @ApiOperation({
    summary: 'Estatísticas do módulo fiscal',
    description:
      'Retorna KPIs consolidados: documentos no mês, volume financeiro, status de certificados.',
  })
  @ApiResponse({ status: 200, description: 'Estatísticas do módulo fiscal.' })
  async getDashboard(
    @Query('clienteId') clienteId?: string,
    @Query('dataInicio') dataInicio?: string,
    @Query('dataFim') dataFim?: string,
  ) {
    const parsedInicio = dataInicio ? new Date(dataInicio) : undefined;
    const parsedFim = dataFim ? new Date(`${dataFim}T23:59:59.999`) : undefined;
    const stats = await this.distribuicaoService.getDashboardStats(
      clienteId,
      Number.isNaN(parsedInicio?.getTime()) ? undefined : parsedInicio,
      Number.isNaN(parsedFim?.getTime()) ? undefined : parsedFim,
    );
    return { data: stats };
  }

  private async sincronizarTipoSeguro(
    clienteId: string,
    tipoDocumento: 'NFE' | 'CTE',
  ): Promise<FiscalSyncResult> {
    try {
      return await this.distribuicaoService.sincronizarCliente(
        clienteId,
        tipoDocumento,
      );
    } catch {
      return {
        status: 'ERRO',
        message: `Não foi possível concluir a consulta de ${tipoDocumento === 'NFE' ? 'NF-e' : 'CT-e'} à SEFAZ.`,
        documentosProcessados: 0,
      };
    }
  }
}

function parseOptionalBoolean(value?: string) {
  return value === undefined ? undefined : value === 'true';
}
