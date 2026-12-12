import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '../auth/auth.guard';
import { StaffOnly } from '../auth/roles.decorator';
import { NfseTabelasService } from './nfse-tabelas.service';

const RELACIONAVEIS = { nbs: true, cindop: true, cclasstrib: true } as const;

/** Consulta às tabelas oficiais da NFS-e (somente leitura, equipe). */
@ApiTags('Clientes NFS-e (Admin)')
@ApiBearerAuth('session-token')
@Controller('admin/nfse/tabelas')
@UseGuards(AuthGuard)
@StaffOnly()
export class NfseTabelasController {
  constructor(private readonly tabelas: NfseTabelasService) {}

  @Get()
  @ApiOperation({ summary: 'Fontes e versões das tabelas oficiais' })
  fontes() {
    return { data: this.tabelas.fontes() };
  }

  @Get('sugestoes/:codigo')
  @ApiOperation({
    summary: 'Sugestões de NBS, cIndOp e cClassTrib para o serviço',
    description:
      'Correlação do Anexo VIII (material oficial em elaboração). A contabilidade confirma cada código.',
  })
  sugestoes(@Param('codigo') codigo: string) {
    return this.tabelas.sugestoes(codigo);
  }

  @Get(':tabela')
  @ApiOperation({
    summary: 'Buscar códigos em uma tabela oficial',
    description:
      'Com `servico` (código nacional), NBS, cIndOp e cClassTrib ficam restritos aos ligados ao serviço.',
  })
  buscar(
    @Param('tabela') tabela: string,
    @Query('busca') busca?: string,
    @Query('cst') cst?: string,
    @Query('servico') servico?: string,
  ) {
    // Com `servico`, só os códigos ligados a ele (quando a correlação cobre).
    const codigos =
      servico && /^\d{6}$/.test(servico) && tabela in RELACIONAVEIS
        ? (this.tabelas.relacionados(servico)[
            tabela as keyof typeof RELACIONAVEIS
          ] ?? undefined)
        : undefined;
    return this.tabelas.buscar(tabela, busca, {
      cst: /^\d{3}$/.test(cst ?? '') ? cst : undefined,
      codigos,
    });
  }
}
