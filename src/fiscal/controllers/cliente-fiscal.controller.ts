import { autoriaUsuario } from '../../common/autoria';
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  Res,
  ServiceUnavailableException,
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
import { CurrentUser } from '../../auth/current-user.decorator';
import { AppLogger } from '../../common/logger.service';
import { RateLimitService } from '../../common/rate-limit.service';
import {
  parsePaginationParams,
  buildPaginatedResponse,
} from '../../common/pagination';
import type { CurrentUser as CurrentUserType } from '../../common/types';
import { ClientesService } from '../../clientes/clientes.service';
import { CertificadoService } from '../services/certificado.service';
import { DistribuicaoDfeService } from '../services/distribuicao-dfe.service';
import { DanfeService } from '../services/danfe.service';
import { ImportacaoXmlFiscalService } from '../services/importacao-xml-fiscal.service';
import {
  type ManifestacaoSefazResult,
  ManifestacaoSefazRejectedError,
  NfeWizardService,
} from '../services/nfewizard.service';
import { UploadCertificadoClienteDto } from '../dto/upload-certificado.dto';
import { ManifestarDocumentoDto } from '../dto/manifestar-documento.dto';
import { QueryDocumentosFiscaisDto } from '../dto/query-documentos-fiscais.dto';
import { QueryItensFiscaisDto } from '../dto/query-itens-fiscais.dto';
import { QueryCteFiscalDto } from '../dto/query-cte-fiscal.dto';
import { parseFiscalEndDate, parseFiscalStartDate } from '../fiscal-date.util';
import {
  FiscalItensService,
  RESUMO_DOCUMENTAL_PARCIAL_OBSERVACAO,
} from '../services/fiscal-itens.service';
import { FiscalCteService } from '../services/fiscal-cte.service';
import { AnalisarListagemChavesDto } from '../dto/analisar-listagem-chaves.dto';
import { ExecutarImportacaoChavesDto } from '../dto/executar-importacao-chaves.dto';
import { ImportacaoChavesFiscalService } from '../services/importacao-chaves-fiscal.service';
import { getRequestId, type RequestWithId } from '../../common/request-id';
import { LivroIssQueryDto } from '../dto/livro-iss.dto';
import { FiscalIssLivroService } from '../services/fiscal-iss-livro.service';

@ApiTags('Fiscal (Cliente)')
@ApiBearerAuth('session-token')
@Controller('fiscal')
@UseGuards(AuthGuard)
export class ClienteFiscalController {
  constructor(
    private readonly clientesService: ClientesService,
    private readonly certificadoService: CertificadoService,
    private readonly distribuicaoService: DistribuicaoDfeService,
    private readonly danfeService: DanfeService,
    private readonly nfeWizardService: NfeWizardService,
    private readonly configService: ConfigService,
    private readonly importacaoXmlService: ImportacaoXmlFiscalService,
    private readonly rateLimit: RateLimitService,
    private readonly logger: AppLogger,
    private readonly fiscalItensService: FiscalItensService,
    private readonly fiscalCteService: FiscalCteService,
    private readonly importacaoChavesService: ImportacaoChavesFiscalService,
    private readonly fiscalIssLivroService: FiscalIssLivroService,
  ) {}

  // ─── Certificado Digital ──────────────────────────────────────────────────

  @Post('certificado/upload')
  @HttpCode(HttpStatus.CREATED)
  @UseInterceptors(FileInterceptor('arquivo'))
  @ApiConsumes('multipart/form-data')
  @ApiOperation({
    summary: 'Upload do certificado digital A1 da empresa',
    description:
      'Envia o certificado A1 (.pfx/.p12) da empresa logada. Valida o CNPJ contra o cadastro.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        arquivo: { type: 'string', format: 'binary' },
        senha: { type: 'string' },
      },
      required: ['arquivo', 'senha'],
    },
  })
  @ApiResponse({
    status: 201,
    description: 'Certificado cadastrado com sucesso.',
  })
  @ApiResponse({
    status: 400,
    description: 'Certificado inválido ou CNPJ não confere.',
  })
  async uploadCertificado(
    @UploadedFile() arquivo: Express.Multer.File,
    @Body() body: UploadCertificadoClienteDto,
    @CurrentUser() user: CurrentUserType,
  ) {
    if (!arquivo) {
      throw new BadRequestException(
        'Arquivo do certificado (.pfx/.p12) é obrigatório.',
      );
    }

    const cliente = await this.clientesService.getClientForUser(user.id);
    if (!cliente) {
      throw new NotFoundException(
        'Empresa não encontrada para o usuário logado.',
      );
    }

    const autoria = autoriaUsuario(user);
    const result = await this.certificadoService.uploadCertificado({
      clienteId: cliente.id,
      pfxBuffer: arquivo.buffer,
      senha: body.senha,
      uploadadoPor: autoria.usuarioId,
      usuarioRepresentadoId: autoria.usuarioRepresentadoId,
    });

    return {
      success: true,
      message: 'Certificado digital cadastrado com sucesso.',
      data: result,
    };
  }

  @Get('certificado')
  @ApiOperation({
    summary: 'Status do certificado digital',
    description:
      'Retorna o status e a validade do certificado digital da empresa logada.',
  })
  @ApiResponse({ status: 200, description: 'Status do certificado.' })
  async getCertificadoStatus(@CurrentUser() user: CurrentUserType) {
    const cliente = await this.clientesService.getClientForUser(user.id);
    if (!cliente) {
      throw new NotFoundException(
        'Empresa não encontrada para o usuário logado.',
      );
    }

    const status = await this.certificadoService.getCertificadoStatus(
      cliente.id,
    );
    return { data: status };
  }

  @Get('status')
  @ApiOperation({
    summary: 'Estado da sincronização fiscal da empresa',
    description:
      'Retorna ambiente, última consulta e próxima consulta da empresa logada.',
  })
  async getStatusSincronizacao(@CurrentUser() user: CurrentUserType) {
    const cliente = await this.clientesService.getClientForUser(user.id);
    if (!cliente) {
      throw new NotFoundException(
        'Empresa não encontrada para o usuário logado.',
      );
    }

    const controles = await this.distribuicaoService.getStatusSincronizacao(
      cliente.id,
    );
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
      'Identifica e importa até 20 XMLs processados de NF-e, NFC-e, CT-e e NFS-e WebISS/ABRASF pertencentes à empresa logada. Eventos, resumos e modelos fora do escopo são ignorados.',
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

    const cliente = await this.clientesService.getClientForUser(user.id);
    if (!cliente) {
      throw new NotFoundException(
        'Empresa não encontrada para o usuário logado.',
      );
    }

    const requestId = this.logger.generateRequestId();
    const result = await this.importacaoXmlService.importar({
      files,
      actorUserId: user.impersonatedBy ?? user.id,
      usuarioRepresentadoId: user.impersonatedBy ? user.id : undefined,
      requestId,
      clienteId: cliente.id,
    });
    this.logger.info('fiscal_xml_import_completed', {
      requestId,
      userId: user.id,
      clienteId: cliente.id,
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
    await this.rateLimit.consume({
      key: `fiscal-key-preview:${user.id}`,
      limit: 20,
      windowMs: 5 * 60_000,
    });
    const cliente = await this.clientesService.getClientForUser(user.id);
    if (!cliente) {
      throw new NotFoundException(
        'Empresa não encontrada para o usuário logado.',
      );
    }
    const data = await this.importacaoChavesService.analisar({
      clienteId: cliente.id,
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
    const cliente = await this.clientesService.getClientForUser(user.id);
    if (!cliente) {
      throw new NotFoundException(
        'Empresa não encontrada para o usuário logado.',
      );
    }
    await this.rateLimit.consume({
      key: `fiscal-key-import:${user.id}:${cliente.id}`,
      limit: 3,
      windowMs: 60 * 60_000,
    });
    const data = await this.importacaoChavesService.executar({
      clienteId: cliente.id,
      chaves: body.chaves,
      forcarReimportacao: body.forcarReimportacao,
      manifestarAutomaticamente: body.manifestarAutomaticamente,
      actorUserId: user.impersonatedBy ?? user.id,
      usuarioRepresentadoId: user.impersonatedBy ? user.id : undefined,
      requestId: getRequestId(request),
    });
    return { success: data.resumo.falhas === 0, data };
  }

  @Get('documentos')
  @ApiOperation({
    summary: 'Listar documentos fiscais da empresa',
    description:
      'Retorna lista paginada dos documentos fiscais pertencentes ao cliente logado.',
  })
  @ApiResponse({ status: 200, description: 'Lista paginada de documentos.' })
  async listDocumentos(
    @Query() query: QueryDocumentosFiscaisDto,
    @CurrentUser() user: CurrentUserType,
  ) {
    const cliente = await this.clientesService.getClientForUser(user.id);
    if (!cliente) {
      throw new NotFoundException(
        'Empresa não encontrada para o usuário logado.',
      );
    }

    const pagination = parsePaginationParams(query);
    const result = await this.distribuicaoService.listDocumentosFiscais({
      clienteId: cliente.id,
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
    summary: 'Listar itens fiscais da empresa',
    description:
      'Consulta itens de NF-e/NFC-e por CFOP, CST/CSOSN, NCM, produto e período de emissão.',
  })
  async listItens(
    @Query() query: QueryItensFiscaisDto,
    @CurrentUser() user: CurrentUserType,
  ) {
    const cliente = await this.clientesService.getClientForUser(user.id);
    if (!cliente) {
      throw new NotFoundException(
        'Empresa não encontrada para o usuário logado.',
      );
    }
    const pagination = parsePaginationParams(query);
    const result = await this.fiscalItensService.listItens({
      clienteId: cliente.id,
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

  @Get('cte')
  @ApiOperation({
    summary: 'Listar CT-e e o respectivo status de escrituração',
  })
  async listCtes(
    @Query() query: QueryCteFiscalDto,
    @CurrentUser() user: CurrentUserType,
  ) {
    const cliente = await this.clientesService.getClientForUser(user.id);
    if (!cliente) throw new NotFoundException('Empresa não encontrada.');
    const pagination = parsePaginationParams(query);
    const result = await this.fiscalCteService.listCtes({
      clienteId: cliente.id,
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

  @Get('documentos/:id/itens')
  @ApiOperation({ summary: 'Listar itens de um documento fiscal' })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  async listItensDocumento(
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @Query() query: QueryItensFiscaisDto,
    @CurrentUser() user: CurrentUserType,
  ) {
    const cliente = await this.clientesService.getClientForUser(user.id);
    if (!cliente) {
      throw new NotFoundException(
        'Empresa não encontrada para o usuário logado.',
      );
    }
    const pagination = parsePaginationParams(query);
    const result = await this.fiscalItensService.listItens({
      clienteId: cliente.id,
      documentoId: id,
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
  async getC190(
    @Query() query: QueryItensFiscaisDto,
    @CurrentUser() user: CurrentUserType,
  ) {
    const cliente = await this.clientesService.getClientForUser(user.id);
    if (!cliente) throw new NotFoundException('Empresa não encontrada.');
    return this.fiscalItensService.getC190({
      clienteId: cliente.id,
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
  async getD100(
    @Query() query: QueryCteFiscalDto,
    @CurrentUser() user: CurrentUserType,
  ) {
    const cliente = await this.clientesService.getClientForUser(user.id);
    if (!cliente) throw new NotFoundException('Empresa não encontrada.');
    return this.fiscalCteService.getD100({
      clienteId: cliente.id,
      documentoId: query.documentoId,
      cfop: query.cfop,
      cst: query.cst,
      dataInicio: parseFiscalStartDate(query.dataInicio),
      dataFim: parseFiscalEndDate(query.dataFim),
    });
  }

  @Get('relatorios/d190')
  @ApiOperation({ summary: 'Apuração analítica de CT-e para o SPED D190' })
  async getD190(
    @Query() query: QueryCteFiscalDto,
    @CurrentUser() user: CurrentUserType,
  ) {
    const cliente = await this.clientesService.getClientForUser(user.id);
    if (!cliente) throw new NotFoundException('Empresa não encontrada.');
    return this.fiscalCteService.getD190({
      clienteId: cliente.id,
      documentoId: query.documentoId,
      cfop: query.cfop,
      cst: query.cst,
      dataInicio: parseFiscalStartDate(query.dataInicio),
      dataFim: parseFiscalEndDate(query.dataFim),
    });
  }

  @Get('relatorios/cte/apuracao-icms')
  @ApiOperation({ summary: 'Crédito de ICMS dos fretes tomados' })
  async getApuracaoIcmsFrete(
    @Query() query: QueryCteFiscalDto,
    @CurrentUser() user: CurrentUserType,
  ) {
    const cliente = await this.clientesService.getClientForUser(user.id);
    if (!cliente) throw new NotFoundException('Empresa não encontrada.');
    return {
      data: await this.fiscalCteService.getApuracaoFrete({
        clienteId: cliente.id,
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
  async getProdutos0200(
    @Query() query: QueryItensFiscaisDto,
    @CurrentUser() user: CurrentUserType,
  ) {
    const cliente = await this.clientesService.getClientForUser(user.id);
    if (!cliente) throw new NotFoundException('Empresa não encontrada.');
    const data = await this.fiscalItensService.getProdutos0200({
      clienteId: cliente.id,
      cfopXml: query.cfopXml,
      tipoOperacao: query.tipoOperacao,
      codigoProduto: query.codigoProduto,
      ncm: query.ncm,
      dataInicio: parseFiscalStartDate(query.dataInicio),
      dataFim: parseFiscalEndDate(query.dataFim),
    });
    return { data };
  }

  @Get('relatorios/livros-icms')
  @ApiOperation({ summary: 'Resumo de entradas e saídas por CFOP e alíquota' })
  async getResumoLivros(
    @Query() query: QueryItensFiscaisDto,
    @CurrentUser() user: CurrentUserType,
  ) {
    const cliente = await this.clientesService.getClientForUser(user.id);
    if (!cliente) throw new NotFoundException('Empresa não encontrada.');
    const filtros = {
      clienteId: cliente.id,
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
    const [data, transportesBlocoD, documentosPeriodo] = await Promise.all([
      this.fiscalItensService.getResumoLivros(filtros),
      this.fiscalCteService.getResumoLivros({
        clienteId: cliente.id,
        documentoId: query.documentoId,
        cfop: query.cfop,
        cst: query.cst,
        dataInicio: filtros.dataInicio,
        dataFim: filtros.dataFim,
      }),
      this.fiscalItensService.getDocumentosPeriodoLivro(filtros),
    ]);
    const documentosValidados = new Set([
      ...data.map((row) => row.documento_fiscal_id),
      ...transportesBlocoD.map((row) => row.documento_fiscal_id),
    ]);
    // Resumo documental por CFOP: parcial em relação ao imposto final (R7.3).
    return {
      data,
      transportes_bloco_d: transportesBlocoD,
      documentos_pendentes: documentosPeriodo.filter(
        (documento) => !documentosValidados.has(documento.documento_fiscal_id),
      ),
      parcial: true,
      observacao: RESUMO_DOCUMENTAL_PARCIAL_OBSERVACAO,
    };
  }

  @Get('relatorios/livros-iss')
  @ApiOperation({
    summary: 'Livro de serviços prestados e tomados e apuração do ISS',
  })
  async getLivroIss(
    @Query() query: LivroIssQueryDto,
    @CurrentUser() user: CurrentUserType,
  ) {
    const cliente = await this.clientesService.getClientForUser(user.id);
    if (!cliente) throw new NotFoundException('Empresa não encontrada.');
    return {
      data: await this.fiscalIssLivroService.obter({
        clienteId: cliente.id,
        competencia: query.competencia,
        tipoOperacao: query.tipoOperacao,
      }),
    };
  }

  @Get('relatorios/livros-iss/pdf')
  @ApiOperation({ summary: 'Exporta o Livro de ISS em PDF' })
  async getLivroIssPdf(
    @Query() query: LivroIssQueryDto,
    @CurrentUser() user: CurrentUserType,
    @Res() res: Response,
  ) {
    const cliente = await this.clientesService.getClientForUser(user.id);
    if (!cliente) throw new NotFoundException('Empresa não encontrada.');
    const buffer = await this.fiscalIssLivroService.gerarPdf({
      clienteId: cliente.id,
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
  async getApuracaoIcms(
    @Query() query: QueryItensFiscaisDto,
    @CurrentUser() user: CurrentUserType,
  ) {
    const cliente = await this.clientesService.getClientForUser(user.id);
    if (!cliente) throw new NotFoundException('Empresa não encontrada.');
    const data = await this.fiscalItensService.getApuracaoIcms({
      clienteId: cliente.id,
      cfop: query.cfop,
      cfopXml: query.cfopXml,
      tipoOperacao: query.tipoOperacao,
      cst: query.cst,
      ncm: query.ncm,
      dataInicio: parseFiscalStartDate(query.dataInicio),
      dataFim: parseFiscalEndDate(query.dataFim),
    });
    return { data };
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
    @CurrentUser() user: CurrentUserType,
  ) {
    const cliente = await this.clientesService.getClientForUser(user.id);
    if (!cliente) {
      throw new NotFoundException(
        'Empresa não encontrada para o usuário logado.',
      );
    }

    const url = await this.distribuicaoService.getXmlDownloadUrl(
      id,
      cliente.id,
    );
    if (!url) throw new NotFoundException('Documento fiscal não encontrado.');
    return { url };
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
    @CurrentUser() user: CurrentUserType,
    @Res() res: Response,
  ) {
    const cliente = await this.clientesService.getClientForUser(user.id);
    if (!cliente) {
      throw new NotFoundException(
        'Empresa não encontrada para o usuário logado.',
      );
    }

    const { buffer, contentType } = await this.danfeService.getDanfePdf(
      id,
      cliente.id,
    );
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Length', buffer.length);
    res.setHeader('Content-Disposition', `inline; filename="${id}.pdf"`);
    res.end(buffer);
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
    @CurrentUser() user: CurrentUserType,
  ) {
    const cliente = await this.clientesService.getClientForUser(user.id);
    if (!cliente) {
      throw new NotFoundException(
        'Empresa não encontrada para o usuário logado.',
      );
    }
    const resultado =
      await this.distribuicaoService.buscarXmlCompletoDoDocumento({
        documentoId: id,
        clienteId: cliente.id,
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

  // ─── Manifestação do Destinatário ─────────────────────────────────────────

  @Post('documentos/:id/manifestar')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Manifestar documento fiscal',
    description:
      'Envia evento de manifestação do destinatário à SEFAZ (Ciência, Confirmação, Desconhecimento, Não Realizada).',
  })
  @ApiParam({ name: 'id', type: String, format: 'uuid' })
  @ApiResponse({
    status: 200,
    description: 'Manifestação enviada com sucesso.',
  })
  @ApiResponse({
    status: 400,
    description: 'Dados inválidos ou justificativa ausente.',
  })
  @ApiResponse({ status: 404, description: 'Documento não encontrado.' })
  async manifestarDocumento(
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @Body() body: ManifestarDocumentoDto,
    @CurrentUser() user: CurrentUserType,
  ) {
    const cliente = await this.clientesService.getClientForUser(user.id);
    if (!cliente) {
      throw new NotFoundException(
        'Empresa não encontrada para o usuário logado.',
      );
    }

    // Validar justificativa para eventos que exigem
    if (
      body.tipoEvento === '210240' &&
      (!body.justificativa || body.justificativa.length < 15)
    ) {
      throw new BadRequestException(
        'Justificativa é obrigatória (mín. 15 caracteres) para Operação não Realizada.',
      );
    }

    const documento =
      await this.distribuicaoService.getDocumentoParaManifestacao(
        id,
        cliente.id,
      );
    if (!documento) {
      throw new NotFoundException('Documento fiscal não encontrado.');
    }
    if (documento.tipoDocumento !== 'NFE' || documento.modelo !== '55') {
      throw new BadRequestException(
        'A manifestação do destinatário está disponível somente para NF-e modelo 55.',
      );
    }
    if (
      documento.manifestacaoStatus === 'CIENCIA' &&
      body.tipoEvento === '210210'
    ) {
      throw new BadRequestException(
        'A Ciência já foi registrada. Selecione uma manifestação conclusiva.',
      );
    }
    if (!cliente.uf || !/^[A-Z]{2}$/.test(cliente.uf)) {
      throw new BadRequestException(
        'Informe uma UF válida no cadastro da empresa antes de manifestar a NF-e.',
      );
    }

    // Enviar manifestação à SEFAZ
    let resultado: ManifestacaoSefazResult;
    try {
      resultado = await this.nfeWizardService.enviarManifestacao({
        clienteId: cliente.id,
        cnpj: cliente.cnpj,
        uf: cliente.uf,
        chaveAcesso: documento.chaveAcesso,
        tipoEvento: body.tipoEvento,
        justificativa: body.justificativa,
      });
    } catch (error: unknown) {
      if (error instanceof ManifestacaoSefazRejectedError) {
        throw new BadRequestException(error.message);
      }
      throw new ServiceUnavailableException(
        'Não foi possível enviar a manifestação à SEFAZ. Verifique o certificado e tente novamente.',
      );
    }

    // Mapear tipo de evento para registro
    const tipoEventoMap: Record<string, string> = {
      '210210': 'MANIFESTACAO_CIENCIA',
      '210200': 'MANIFESTACAO_CONFIRMACAO',
      '210220': 'MANIFESTACAO_DESCONHECIMENTO',
      '210240': 'MANIFESTACAO_NAO_REALIZADA',
    };

    // Registrar evento no banco
    await this.distribuicaoService.registrarManifestacao({
      documentoId: id,
      tipoEvento: tipoEventoMap[body.tipoEvento],
      codigoEvento: body.tipoEvento,
      protocolo: resultado.protocolo,
      statusSefaz: resultado.status,
      motivoSefaz: resultado.motivo,
      autoria: autoriaUsuario(user),
    });

    let xmlStatus: 'OBTIDO' | 'PENDENTE' | 'NAO_APLICAVEL' = 'NAO_APLICAVEL';
    if (body.tipoEvento === '210210' || body.tipoEvento === '210200') {
      try {
        xmlStatus =
          await this.distribuicaoService.buscarXmlCompletoAposManifestacao({
            documentoId: id,
            clienteId: cliente.id,
            cnpj: cliente.cnpj,
            uf: cliente.uf,
            chaveAcesso: documento.chaveAcesso,
          });
      } catch {
        // O evento ja foi autorizado. Falha ou atraso na distribuicao do XML
        // nao pode transformar uma manifestacao bem-sucedida em erro.
        xmlStatus = 'PENDENTE';
      }
    }

    return {
      success: true,
      message:
        xmlStatus === 'PENDENTE'
          ? 'Manifestação enviada. A SEFAZ ainda está preparando o XML completo; o sistema tentará obtê-lo na próxima sincronização.'
          : 'Manifestação enviada com sucesso à SEFAZ.',
      data: {
        protocolo: resultado.protocolo,
        status_sefaz: resultado.status,
        motivo: resultado.motivo,
        xml_status: xmlStatus,
      },
    };
  }
}

function parseOptionalBoolean(value?: string) {
  return value === undefined ? undefined : value === 'true';
}
