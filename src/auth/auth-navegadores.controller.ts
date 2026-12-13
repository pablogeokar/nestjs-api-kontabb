import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { AprovarSolicitacaoDto, ListarNavegadoresDto } from './auth.dto';
import { AuthGuard } from './auth.guard';
import type { AuthorizedRequest } from './auth.service';
import { NavegadoresService } from './navegadores.service';
import { RequireRecentMfa } from './recent-mfa.decorator';
import { AdminOnly, AnyRole } from './roles.decorator';
import { SolicitacoesNavegadorService } from './solicitacoes-navegador.service';
import { StaffAvisosService } from './staff-avisos.service';
import { erroHttp } from './staff-errors';

@ApiTags('Autenticação')
@Controller('auth')
@UseGuards(AuthGuard)
export class AuthNavegadoresController {
  constructor(
    private readonly solicitacoes: SolicitacoesNavegadorService,
    private readonly navegadores: NavegadoresService,
    private readonly avisos: StaffAvisosService,
  ) {}

  @Get('solicitacoes-navegador')
  @AdminOnly()
  @ApiOperation({ summary: 'Listar solicitações de navegador pendentes' })
  async listarSolicitacoes() {
    const itens = await this.solicitacoes.listarPendentes();
    return {
      solicitacoes: itens.map((item) => ({
        ...item,
        criadaEm: item.criadaEm.toISOString(),
        expiraEm: item.expiraEm.toISOString(),
      })),
    };
  }

  @Post('solicitacoes-navegador/:id/aprovar')
  @AdminOnly()
  @RequireRecentMfa()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Aprovar a solicitação de navegador' })
  async aprovar(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: AprovarSolicitacaoDto,
    @Req() req: AuthorizedRequest,
  ) {
    const resultado = await this.solicitacoes.aprovar(
      req.user!.id,
      id,
      body.codigoVerificacao,
    );
    this.avisos.avisarNavegadorCadastrado({
      userId: resultado.userId,
      ...resultado.aviso,
    });
    return { success: true };
  }

  @Post('solicitacoes-navegador/:id/recusar')
  @AdminOnly()
  @RequireRecentMfa()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Recusar a solicitação de navegador' })
  async recusar(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: AuthorizedRequest,
  ) {
    await this.solicitacoes.recusar(req.user!.id, id);
    return { success: true };
  }

  @Get('navegadores')
  @AnyRole()
  @ApiOperation({ summary: 'Listar os navegadores do usuário autenticado' })
  async listarProprios(@Req() req: AuthorizedRequest) {
    this.exigirSessaoDoPapel(req);
    const atual = this.navegadorAtual(req);
    const itens = await this.navegadores.listarProprios(req.user!.id, atual);
    return { navegadores: itens.map((item) => this.serializar(item)) };
  }

  @Get('admin/navegadores')
  @AdminOnly()
  @ApiOperation({
    summary: 'Listar os navegadores de staff ou de clientes',
    description:
      'papel=STAFF (padrão) ou CLIENTE; busca por nome ou e-mail; limite padrão 200.',
  })
  async listarStaff(
    @Query() query: ListarNavegadoresDto,
    @Req() req: AuthorizedRequest,
  ) {
    const itens = await this.navegadores.listar(this.navegadorAtual(req), {
      papel: query.papel,
      busca: query.busca,
      limite: query.limite,
    });
    return { navegadores: itens.map((item) => this.serializar(item)) };
  }

  @Post('navegadores/:id/revogar')
  @AnyRole()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Revogar um navegador' })
  async revogar(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: AuthorizedRequest,
  ) {
    this.exigirSessaoDoPapel(req);
    const decision = req.authDecision;
    const resultado = await this.navegadores.revogar(
      {
        id: req.user!.id,
        role: req.user!.role,
        navegadorId: decision?.ok ? decision.session.navegadorId : null,
        mfaConfirmadoEm: decision?.ok ? decision.session.mfaConfirmadoEm : null,
      },
      id,
    );
    this.avisos.avisarTitular(resultado.titularId, 'NAVEGADOR_REVOGADO');
    return { success: true };
  }

  /** CLIENTE só administra navegadores com sessão WEB_CLIENTE (cookie + navegador). */
  private exigirSessaoDoPapel(req: AuthorizedRequest): void {
    const decision = req.authDecision;
    if (
      req.user?.role === 'CLIENTE' &&
      !(decision?.ok && decision.session.tipo === 'WEB_CLIENTE')
    ) {
      throw erroHttp(403, 'SEM_PERMISSAO', 'Sem permissão.');
    }
  }
  private navegadorAtual(req: AuthorizedRequest): string | null {
    const decision = req.authDecision;
    return decision?.ok ? decision.session.navegadorId : null;
  }

  private serializar<
    T extends {
      criadoEm: Date;
      ultimoLoginEm: Date | null;
      expiraEm: Date | null;
      revogadoEm: Date | null;
    },
  >(item: T) {
    return {
      ...item,
      criadoEm: item.criadoEm.toISOString(),
      ultimoLoginEm: item.ultimoLoginEm?.toISOString() ?? null,
      expiraEm: item.expiraEm?.toISOString() ?? null,
      revogadoEm: item.revogadoEm?.toISOString() ?? null,
    };
  }
}
