import { Injectable, NotFoundException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { PaginatedResponse } from '../common/types';
import { DatabaseService } from '../database/database.service';
import { apuracaoObrigacoes } from './obrigacoes-apuracao.sql';
import {
  calendarioObrigacoes,
  gerarJanelaCompetencias,
} from './obrigacoes-competencia';
import type { ObrigacoesPainelDto } from './obrigacoes.dto';
import {
  resultadoDetalhe,
  resultadoFechamento,
  resultadoPainel,
} from './obrigacoes-resultados.sql';

type Categoria = 'GUIA' | 'RH';

interface Entrega {
  id: string;
  tipo: string;
  fonte: Categoria;
  arquivoNome: string;
  vencimento: string | null;
  valor: string | null;
  statusDocumento: 'PENDENTE' | 'VENCIDO' | 'PAGO' | null;
  criadoEm: string;
  numeroParcelamento: string | null;
}

export interface GrupoEntrega {
  categoria: Categoria;
  codigo: string;
  label: string;
  entregas: Entrega[];
}

interface MesCliente {
  competencia: string;
  esperadas: number;
  enviadas: number;
  faltantes: number;
  atrasadas: number;
  extrasCount: number;
  statusGeral: 'COMPLETO' | 'PARCIAL' | 'CRITICO' | 'SEM_OBRIGACOES';
}

interface Detalhe extends MesCliente {
  alertas: ('FOLHA_SEM_ENCARGO' | 'RESCISAO_CONFERIR_FGTS')[];
  itens: (GrupoEntrega & {
    origemInferencia: 'CADASTRO' | 'HISTORICO' | 'CADASTRO_E_HISTORICO';
    status: 'ENVIADA' | 'PENDENTE' | 'ATRASADA';
  })[];
  extras: GrupoEntrega[];
}

export interface Cliente {
  id: string;
  razaoSocial: string;
  nomeFantasia: string | null;
  cnpj: string;
  cpf: string | null;
  tipoPessoa: 'PF' | 'PJ';
  regimeTributario:
    'SIMPLES_NACIONAL' | 'LUCRO_PRESUMIDO' | 'LUCRO_REAL' | null;
  apuraIcms: boolean;
}

export interface LinhaPainel {
  cliente: Cliente;
  competenciaAtual: Detalhe;
  historico: Record<string, MesCliente>;
}

export interface Resumo {
  totalClientesAtivos: number;
  clientesCompletos: number;
  clientesComPendencia: number;
  clientesComAtraso: number;
  obrigacoesEsperadas: number;
  obrigacoesEnviadas: number;
  obrigacoesFaltantes: number;
  obrigacoesAtrasadas: number;
  extrasEnviadas: number;
  porTipo: (Omit<GrupoEntrega, 'entregas'> & {
    esperadas: number;
    enviadas: number;
    faltantes: number;
  })[];
}

interface FechamentoRow extends Record<string, unknown> {
  competencia: string;
  resumo: Resumo;
  semGuia: number;
  semFolha: number;
  clientesPrioritarios: { cliente: string; faltantes: number }[];
}

@Injectable()
export class ObrigacoesService {
  constructor(private readonly database: DatabaseService) {}

  async painel(query: ObrigacoesPainelDto) {
    const calendario = calendarioObrigacoes();
    const { mesCorrente, competenciaFechamento } = calendario;
    const competenciaFoco = query.competencia ?? competenciaFechamento;
    const fim = competenciaFoco > mesCorrente ? competenciaFoco : mesCorrente;
    const janelaPrincipal = gerarJanelaCompetencias(
      fim,
      Number(query.meses ?? 6),
    );
    // Se o foco estiver no futuro distante, mantenha o mês corrente na janela.
    const janela = janelaPrincipal.some(({ iso }) => iso === mesCorrente)
      ? janelaPrincipal
      : [
          gerarJanelaCompetencias(mesCorrente, 1)[0],
          ...janelaPrincipal.slice(1),
        ];
    const competencias = [
      ...new Set([...janela.map(({ iso }) => iso), competenciaFoco]),
    ];
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 15;
    const [row] = await this.database.db.execute<{
      resumo: Resumo;
      data: LinhaPainel[];
    }>(sql`
      ${apuracaoObrigacoes(calendario, competencias, query)}
      ${resultadoPainel(
        competenciaFoco,
        janela.map(({ dateDia1 }) => dateDia1),
        query,
        page,
        pageSize,
      )}
    `);

    const total = row.resumo.totalClientesAtivos;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const pagination: PaginatedResponse<unknown>['pagination'] = {
      page,
      pageSize,
      total,
      totalPages,
      hasNext: page < totalPages,
      hasPrev: page > 1,
    };

    return {
      competenciaFoco,
      mesCorrente,
      competenciaFechamento,
      meses: janela.map(({ iso, br, label }) => ({
        competencia: iso,
        periodoBr: br,
        label,
        isMesCorrente: iso === mesCorrente,
        isCompetenciaFechamento: iso === competenciaFechamento,
      })),
      resumo: row.resumo,
      data: row.data,
      pagination,
    };
  }

  async detalhe(clienteId: string, competencia?: string) {
    const calendario = calendarioObrigacoes();
    const foco = competencia ?? calendario.competenciaFechamento;
    const [row] = await this.database.db.execute<{
      cliente: Cliente;
      detalhe: Detalhe;
    }>(sql`
      ${apuracaoObrigacoes(calendario, [foco], { clienteId })}
      ${resultadoDetalhe}
    `);
    if (!row) throw new NotFoundException('Cliente ativo não encontrado.');
    return { cliente: row.cliente, ...row.detalhe };
  }

  async resumoCompetencia(competencia?: string, hoje?: string) {
    const calendario = calendarioObrigacoes(hoje);
    const foco = competencia ?? calendario.competenciaFechamento;
    const meses = [...new Set([foco, calendario.competenciaFechamento])];
    const rows = await this.database.db.execute<FechamentoRow>(sql`
      ${apuracaoObrigacoes(calendario, meses)}
      ${resultadoFechamento}
    `);
    const selecionado = rows.find((row) => row.competencia === foco)!;
    const fechamentoPadrao = rows.find(
      (row) => row.competencia === calendario.competenciaFechamento,
    )!;
    const { resumo, semGuia, semFolha } = selecionado;

    return {
      fechamento: {
        competencia: foco,
        totalClientes: resumo.totalClientesAtivos,
        semGuia,
        semFolha,
        mesCorrente: calendario.mesCorrente,
        competenciaPadrao: calendario.competenciaFechamento,
        clientesCompletos: resumo.clientesCompletos,
        clientesComPendencia: resumo.clientesComPendencia,
        clientesComAtraso: resumo.clientesComAtraso,
        obrigacoes: {
          esperadas: resumo.obrigacoesEsperadas,
          enviadas: resumo.obrigacoesEnviadas,
          faltantes: resumo.obrigacoesFaltantes,
          atrasadas: resumo.obrigacoesAtrasadas,
          extrasEnviadas: resumo.extrasEnviadas,
        },
        porTipo: resumo.porTipo,
      },
      clientesComAtraso: fechamentoPadrao.resumo.clientesComAtraso,
      clientesPrioritarios: fechamentoPadrao.clientesPrioritarios,
    };
  }
}
