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
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { PrimeiroAdminService } from '../auth/primeiro-admin.service';
import { StaffCookies } from '../auth/staff-cookies';
import { AtivacaoInicialDto } from './usuarios.dto';
import { UsuariosService } from './usuarios.service';
import {
  ChangePasswordDto,
  CreateUsuarioDto,
  UpdateUsuarioDto,
} from './usuarios.dto';
import { AuthGuard } from '../auth/auth.guard';
import type { AuthorizedRequest } from '../auth/auth.service';
import { RequireRecentMfa } from '../auth/recent-mfa.decorator';
import { StaffSecurityAdminService } from '../auth/staff-security-admin.service';
import { erroHttp } from '../auth/staff-errors';
import {
  TrustedOriginGuard,
  TrustedOriginOnly,
} from '../auth/trusted-origin.guard';
import { AdminOnly } from '../auth/roles.decorator';
import { CurrentUser } from '../auth/current-user.decorator';
import { AppLogger } from '../common/logger.service';
import {
  parsePaginationParams,
  buildPaginatedResponse,
} from '../common/pagination';
import type { CurrentUser as CurrentUserType } from '../common/types';

@ApiTags('Usuários')
@ApiBearerAuth('session-token')
@Controller('admin/usuarios')
@UseGuards(TrustedOriginGuard, AuthGuard)
@AdminOnly()
export class UsuariosController {
  constructor(
    private readonly primeiroAdmin: PrimeiroAdminService,
    private readonly cookies: StaffCookies,
    private readonly usuariosService: UsuariosService,
    private readonly logger: AppLogger,
    private readonly staffSecurityAdmin: StaffSecurityAdminService,
  ) {}

  private podeConvidarStaff(req: AuthorizedRequest): boolean {
    const decision = req.authDecision;
    return !!decision?.ok && decision.session.tipo === 'WEB_STAFF';
  }

  @Get()
  @ApiOperation({
    summary: 'Listar usuários do sistema',
    description:
      'Retorna lista paginada de usuários (ADMIN e COLABORADOR). Permite filtros por role e busca por nome/e-mail.',
  })
  @ApiQuery({
    name: 'page',
    required: false,
    type: Number,
    description: 'Número da página',
  })
  @ApiQuery({
    name: 'pageSize',
    required: false,
    type: Number,
    description: 'Itens por página',
  })
  @ApiQuery({
    name: 'role',
    required: false,
    type: String,
    description: 'Filtrar por role (ADMIN, COLABORADOR)',
  })
  @ApiQuery({
    name: 'search',
    required: false,
    type: String,
    description: 'Busca por nome ou e-mail',
  })
  @ApiResponse({ status: 200, description: 'Lista paginada de usuários.' })
  @ApiResponse({ status: 401, description: 'Não autorizado.' })
  @ApiResponse({ status: 403, description: 'Sem permissão (apenas admin).' })
  async list(
    @Req() req: AuthorizedRequest,
    @Query()
    query: {
      page?: string;
      pageSize?: string;
      role?: string;
      search?: string;
    },
  ) {
    const pagination = parsePaginationParams(query);
    const result = await this.usuariosService.listSystemUsers({
      role: query.role || '',
      search: query.search?.trim() || '',
      pagination,
    });
    return {
      ...buildPaginatedResponse(result.data, result.total, pagination),
      // A confirmação recente continua sendo verificada ao emitir o convite.
      podeConvidarStaff: this.podeConvidarStaff(req),
      podeAtivarPrimeiroAdmin:
        !this.podeConvidarStaff(req) && (await this.primeiroAdmin.disponivel()),
    };
  }

  @Post('primeiro-admin/enviar')
  @TrustedOriginOnly()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Enviar instruções de ativação ao primeiro administrador',
  })
  async enviarAtivacaoInicial(
    @Req() req: AuthorizedRequest,
    @Body() body: AtivacaoInicialDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    if (
      !req.authDecision?.ok ||
      req.authDecision.session.tipo !== 'LEGADA' ||
      !req.user
    )
      throw erroHttp(403, 'SEM_PERMISSAO', 'Sem permissão.');
    res.setHeader('Cache-Control', 'no-store');
    const desafio = await this.primeiroAdmin.enviar(req.user, body.senha);
    this.cookies.definirPreauth(res, desafio.segredo, desafio.expiraEm);
    return { expiraEm: desafio.expiraEm.toISOString() };
  }

  @Post()
  @ApiOperation({
    summary: 'Criar usuário do sistema',
    description:
      'Cria um novo usuário (ADMIN ou COLABORADOR) com e-mail e senha.',
  })
  @ApiBody({ type: CreateUsuarioDto })
  @ApiResponse({ status: 201, description: 'Usuário criado com sucesso.' })
  @ApiResponse({
    status: 400,
    description: 'E-mail já cadastrado ou dados inválidos.',
  })
  async create(
    @Body() body: CreateUsuarioDto,
    @CurrentUser() currentUser: CurrentUserType,
  ) {
    const requestId = this.logger.generateRequestId();
    const { name, email, password, role = 'COLABORADOR' } = body;

    if (await this.usuariosService.existsByEmail(email.trim().toLowerCase())) {
      throw new BadRequestException('Email já cadastrado.');
    }

    const result = await this.usuariosService.createSystemUser({
      requestId,
      actorUserId: currentUser.id,
      name: name.trim(),
      email: email.trim().toLowerCase(),
      password,
      role,
    });

    if (!result.ok) {
      if (result.code === 'DUPLICATE')
        throw new BadRequestException('Email já cadastrado.');
      if (result.code === 'INVALID_ROLE')
        throw new BadRequestException('Role inválida.');
      throw new BadRequestException('Erro ao criar usuário.');
    }

    return { success: true, user: { id: result.userId, name, email, role } };
  }

  @Patch(':id')
  @ApiOperation({
    summary: 'Atualizar usuário',
    description:
      'Atualiza nome e/ou role de um usuário. Não é possível alterar o próprio perfil por esta rota.',
  })
  @ApiParam({ name: 'id', type: String, description: 'ID do usuário' })
  @ApiBody({ type: UpdateUsuarioDto })
  @ApiResponse({ status: 200, description: 'Usuário atualizado.' })
  @ApiResponse({
    status: 400,
    description: 'Tentativa de alterar o próprio perfil.',
  })
  @ApiResponse({ status: 404, description: 'Usuário não encontrado.' })
  async update(
    @Param('id') id: string,
    @Body() body: UpdateUsuarioDto,
    @CurrentUser() currentUser: CurrentUserType,
  ) {
    if (id === currentUser.id) {
      throw new BadRequestException(
        'Você não pode alterar seu próprio perfil por aqui.',
      );
    }
    const updated = await this.usuariosService.updateSystemUser({
      userId: id,
      actorUserId: currentUser.id,
      name: body.name?.trim(),
      role: body.role,
    });
    if (!updated) throw new NotFoundException('Usuário não encontrado.');
    return { success: true };
  }

  @Delete(':id')
  @ApiOperation({
    summary: 'Excluir usuário',
    description:
      'Remove um usuário do sistema. Não é possível excluir a própria conta.',
  })
  @ApiParam({ name: 'id', type: String, description: 'ID do usuário' })
  @ApiResponse({ status: 200, description: 'Usuário excluído.' })
  @ApiResponse({
    status: 400,
    description: 'Tentativa de excluir a própria conta.',
  })
  @ApiResponse({ status: 404, description: 'Usuário não encontrado.' })
  async delete(
    @Param('id') id: string,
    @CurrentUser() currentUser: CurrentUserType,
  ) {
    if (id === currentUser.id) {
      throw new BadRequestException('Você não pode excluir sua própria conta.');
    }
    const deleted = await this.usuariosService.deleteSystemUser({
      userId: id,
      actorUserId: currentUser.id,
    });
    if (!deleted) throw new NotFoundException('Usuário não encontrado.');
    return { success: true, message: 'Usuário excluído com sucesso.' };
  }

  @Patch(':id/password')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Alterar senha do usuário',
    description: 'Redefine a senha de um usuário do sistema.',
  })
  @ApiParam({ name: 'id', type: String, description: 'ID do usuário' })
  @ApiBody({ type: ChangePasswordDto })
  @ApiResponse({ status: 200, description: 'Senha atualizada com sucesso.' })
  @ApiResponse({ status: 404, description: 'Usuário não encontrado.' })
  async changePassword(
    @Param('id') id: string,
    @Body() body: ChangePasswordDto,
    @CurrentUser() currentUser: CurrentUserType,
  ) {
    const updated = await this.usuariosService.changePassword({
      userId: id,
      actorUserId: currentUser.id,
      password: body.password,
    });
    if (!updated) throw new NotFoundException('Usuário não encontrado.');
    return { success: true, message: 'Senha atualizada com sucesso.' };
  }

  @Post(':id/habilitar-seguranca')
  @RequireRecentMfa()
  @TrustedOriginOnly()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Habilitar a segurança da conta (presencial)',
    description:
      'Marca a conta como sob a exigência de autenticador e navegador e devolve, uma única vez, um convite curto de 15 minutos para a pessoa ativar na própria máquina. Exige sessão web de ADMIN com MFA recente.',
  })
  @ApiParam({ name: 'id', type: String, description: 'ID do usuário' })
  @ApiResponse({ status: 200, description: 'Convite emitido.' })
  @ApiResponse({ status: 409, description: 'A conta já tem autenticador.' })
  async habilitarSeguranca(
    @Param('id') id: string,
    @Req() req: AuthorizedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    if (!this.podeConvidarStaff(req)) {
      throw erroHttp(403, 'SEM_PERMISSAO', 'Sem permissão.');
    }
    res.setHeader('Cache-Control', 'no-store');
    const { convite, expiraEm } =
      await this.staffSecurityAdmin.habilitarPresencial(req.user!.id, id);
    return { convite, expiraEm: expiraEm.toISOString() };
  }
}
