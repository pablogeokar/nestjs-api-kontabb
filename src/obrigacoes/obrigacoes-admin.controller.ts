import {
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { AuthGuard } from '../auth/auth.guard';
import { StaffOnly } from '../auth/roles.decorator';
import { TIPOS_OBRIGACAO } from './obrigacoes-catalogo';
import {
  ObrigacoesCompetenciaDto,
  ObrigacoesPainelDto,
  REGIMES_PAINEL,
  STATUS_PAINEL,
} from './obrigacoes.dto';
import { ObrigacoesService } from './obrigacoes.service';

@ApiTags('Obrigações')
@ApiBearerAuth('session-token')
@ApiResponse({ status: 400, description: 'Parâmetros inválidos.' })
@ApiResponse({ status: 401, description: 'Sessão necessária.' })
@ApiResponse({ status: 403, description: 'Acesso restrito à equipe.' })
@Controller('admin')
@UseGuards(AuthGuard)
@StaffOnly()
export class ObrigacoesAdminController {
  constructor(private readonly obrigacoes: ObrigacoesService) {}

  @Get('obrigacoes/painel')
  @ApiOperation({ summary: 'Mapa mensal de obrigações por cliente' })
  @ApiQuery({ name: 'competencia', required: false, example: '2026-11' })
  @ApiQuery({ name: 'meses', required: false, enum: ['6', '12'] })
  @ApiQuery({ name: 'status', required: false, enum: STATUS_PAINEL })
  @ApiQuery({ name: 'tipo', required: false, enum: TIPOS_OBRIGACAO })
  @ApiQuery({ name: 'regime', required: false, enum: REGIMES_PAINEL })
  @ApiQuery({ name: 'tipoPessoa', required: false, enum: ['PF', 'PJ'] })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'pageSize', required: false, type: Number })
  @ApiResponse({
    status: 200,
    description: 'Checklist, histórico e resumo paginados.',
  })
  painel(@Query() query: ObrigacoesPainelDto) {
    return this.obrigacoes.painel(query);
  }

  @Get('clientes/:clientId/obrigacoes')
  @ApiOperation({
    summary: 'Detalhes das obrigações do cliente em uma competência',
  })
  @ApiQuery({ name: 'competencia', required: false, example: '2026-11' })
  @ApiResponse({
    status: 200,
    description: 'Obrigações esperadas e entregas do cliente.',
  })
  @ApiResponse({ status: 404, description: 'Cliente ativo não encontrado.' })
  detalhe(
    @Param('clientId', new ParseUUIDPipe({ version: '4' })) clientId: string,
    @Query() query: ObrigacoesCompetenciaDto,
  ) {
    return this.obrigacoes.detalhe(clientId, query.competencia);
  }
}
