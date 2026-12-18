import { createHash } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import type { RevisaoSimplesDto } from '../dto/simples-nacional.dto';
import { fromScaledInteger } from '../sped/sped-decimal';
import {
  type classificarServicoSimples,
  type RegraServico,
  servicoMemorizavel,
} from './simples-servicos';
import {
  identidadeServico,
  type RegraAprendida,
} from './simples-preferencias-servico';
import {
  chaveRegraMercadoria,
  type IsencaoAprendida,
} from './simples-preferencias-mercadoria';
import type { segregacaoMercadoriaSimples } from './simples-receita';

type Servico = ReturnType<typeof classificarServicoSimples>;
type Indicio = NonNullable<
  ReturnType<typeof segregacaoMercadoriaSimples>['indicio']
>;

export class ConferenciaSimples {
  readonly servicos: (Servico & {
    chave: string;
    nota: string;
    regraAprendida?: RegraAprendida;
    somenteCompetencia?: boolean;
    receita: string;
    revisao: RevisaoSimplesDto | null;
  })[] = [];
  readonly mercadorias: (Indicio & {
    chave: string;
    receita: string;
    monofasico: boolean;
    anexo: string;
    tratamento: string;
    revisao: RevisaoSimplesDto | null;
    regraEstadual: string | null;
    cfop: string | null;
    chaveRegra?: string;
    regraAprendida?: IsencaoAprendida;
  })[] = [];
  readonly bases = {
    tributada: 0n,
    isenta: 0n,
    st: 0n,
    foraDas: 0n,
    revisao: 0n,
  };
  private readonly revisoes: Map<string, RevisaoSimplesDto>;
  private readonly usadas = new Set<string>();

  constructor(
    private readonly clienteId: string,
    private readonly competencia: string,
    revisoes: RevisaoSimplesDto[] = [],
    private readonly regras: ReadonlyMap<string, RegraAprendida> = new Map(),
    private readonly isencoes: ReadonlyMap<
      string,
      IsencaoAprendida
    > = new Map(),
  ) {
    this.revisoes = new Map(revisoes.map((r) => [r.chave, r]));
  }

  private chave(...dados: unknown[]) {
    return createHash('sha256')
      .update(JSON.stringify([this.clienteId, this.competencia, ...dados]))
      .digest('hex');
  }

  private decisao(chave: string) {
    const revisao = this.revisoes.get(chave);
    if (!revisao) return null;
    this.usadas.add(chave);
    return revisao;
  }

  servico(dados: Servico, id: string, nota: string, valor: bigint) {
    const receita = fromScaledInteger(valor);
    const chave = this.chave('NFSE', id, dados, receita);
    const revisao = this.decisao(chave);
    const memorizar = servicoMemorizavel(dados);
    const regraAprendida =
      memorizar && !revisao
        ? this.regras.get(identidadeServico(dados))
        : undefined;
    const regra =
      revisao?.tratamento ?? regraAprendida?.tratamento ?? dados.regra;
    if (regra === 'ICMS_ISENTO' || regra === 'SEM_ISENCAO')
      throw new BadRequestException('Tratamento inválido para serviço.');
    this.servicos.push({
      ...dados,
      regra,
      chave,
      nota,
      receita,
      revisao,
      ...(!memorizar && { somenteCompetencia: true }),
      ...(regraAprendida && { regraAprendida }),
    });
    return regra;
  }

  mercadoria(
    indicio: Indicio | null | undefined,
    anexo: string,
    monofasico: boolean,
    uf: string | null,
    valor: bigint,
    situacao: 'st' | 'foraDas' | 'tributada' | 'isenta',
    regraEstadual: string | null,
    cfop: string | null,
  ) {
    if (indicio) {
      const receita = fromScaledInteger(valor);
      const chave = this.chave(
        'ICMS',
        uf,
        anexo,
        monofasico,
        indicio,
        receita,
        regraEstadual,
      );
      const revisao = situacao === 'tributada' ? this.decisao(chave) : null;
      if (
        revisao &&
        revisao.tratamento !== 'ICMS_ISENTO' &&
        revisao.tratamento !== 'SEM_ISENCAO'
      )
        throw new BadRequestException('Tratamento inválido para mercadoria.');
      const chaveRegra =
        situacao === 'tributada'
          ? chaveRegraMercadoria(
              this.clienteId,
              indicio,
              uf,
              cfop,
              anexo,
              monofasico,
              regraEstadual,
            )
          : null;
      const regraAprendida =
        chaveRegra && !revisao ? this.isencoes.get(chaveRegra) : undefined;
      if (revisao?.tratamento === 'ICMS_ISENTO' || regraAprendida)
        situacao = 'isenta';
      const pendente = situacao === 'tributada' && !revisao;
      if (pendente) this.bases.revisao += valor;
      this.mercadorias.push({
        ...indicio,
        cfop,
        ...(chaveRegra && { chaveRegra }),
        ...(regraAprendida && { regraAprendida }),
        anexo,
        monofasico,
        chave,
        receita,
        regraEstadual,
        revisao,
        tratamento: pendente ? 'revisao' : situacao,
      });
    }
    this.bases[situacao] += valor;
    return situacao;
  }

  finalizar(resolver: (regra: RegraServico) => string) {
    if (this.usadas.size !== this.revisoes.size)
      throw new BadRequestException(
        'A classificação mudou. Atualize a prévia antes de repetir a revisão.',
      );
    // Ordem determinística para comparar a memória do rascunho com a
    // leitura de fechamento, independente da ordem de retorno do banco.
    this.servicos.sort(
      (a, b) =>
        (a.nota ?? '').localeCompare(b.nota ?? '', 'pt-BR', {
          numeric: true,
        }) || a.chave.localeCompare(b.chave),
    );
    this.mercadorias.sort((a, b) => a.chave.localeCompare(b.chave));
    const servicos = this.servicos.map((s) => ({
      ...s,
      anexo: resolver(s.regra),
    }));
    const pendentes = servicos.filter(
      (s) => s.alerta && !s.revisao && !s.regraAprendida,
    ).length;
    const pendencias: string[] = [];
    if (pendentes)
      pendencias.push(
        `Revise o enquadramento de serviços em ${pendentes} NFS-e. O anexo indicado é provisório.`,
      );
    if (this.bases.revisao > 0n)
      pendencias.push(
        'Confira os itens com indicação de isenção de ICMS sem benefício integral confirmado para o Simples. A prévia mantém o ICMS aplicável.',
      );
    return {
      servicos,
      mercadorias: this.mercadorias,
      pendencias,
      basesIcms: Object.fromEntries(
        Object.entries(this.bases).map(([k, v]) => [k, fromScaledInteger(v)]),
      ),
    };
  }
}
