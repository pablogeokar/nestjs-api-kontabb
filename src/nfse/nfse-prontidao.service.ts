import { Injectable } from '@nestjs/common';
import { and, desc, eq, gt, gte, isNull, lte, or, sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.service';
import {
  certificadosDigitais,
  clientes,
  nfseEmissorConfiguracoes,
  nfseServicos,
} from '../database/schema';
import {
  ambienteDaImplantacao,
  transmissaoGlobalAtiva,
  type NfseAmbiente,
} from './nfse.constants';
import { DESTINOS_OFICIAIS } from './autorizador/nfse-destinos';
import { pacoteParaVersao, VERSOES_SERIALIZAVEIS } from './dps/nfse-artefatos';

export interface NfsePendencia {
  codigo: string;
  mensagem: string;
}

export interface NfseProntidao {
  ambiente: NfseAmbiente;
  transmissao_ativa: boolean;
  pronto: boolean;
  pendencias: NfsePendencia[];
  servicos: {
    id: string;
    codigo_tributacao_nacional: string;
    descricao: string;
  }[];
}

/** Avalia a aptidão fiscal e técnica da empresa no ambiente da implantação. */
@Injectable()
export class NfseProntidaoService {
  constructor(private readonly database: DatabaseService) {}

  async avaliar(clienteId: string): Promise<NfseProntidao> {
    const ambiente = ambienteDaImplantacao();
    const hoje = sql`current_date`;
    const pendencias: NfsePendencia[] = [];
    const pend = (codigo: string, mensagem: string) =>
      pendencias.push({ codigo, mensagem });

    const [cliente] = await this.database.db
      .select({
        tipoPessoa: clientes.tipoPessoa,
        municipio: clientes.codigoMunicipioIbge,
        im: clientes.inscricaoMunicipal,
      })
      .from(clientes)
      .where(eq(clientes.id, clienteId))
      .limit(1);

    const [config] = await this.database.db
      .select()
      .from(nfseEmissorConfiguracoes)
      .where(
        and(
          eq(nfseEmissorConfiguracoes.clienteId, clienteId),
          eq(nfseEmissorConfiguracoes.ambiente, ambiente),
          eq(nfseEmissorConfiguracoes.ativo, true),
          lte(nfseEmissorConfiguracoes.vigenciaInicio, hoje as never),
          or(
            isNull(nfseEmissorConfiguracoes.vigenciaFim),
            gte(nfseEmissorConfiguracoes.vigenciaFim, hoje as never),
          ),
        ),
      )
      .orderBy(desc(nfseEmissorConfiguracoes.vigenciaInicio))
      .limit(1);

    const servicos = await this.database.db
      .select({
        id: nfseServicos.id,
        codigo_tributacao_nacional: nfseServicos.codigoTributacaoNacional,
        descricao: nfseServicos.descricao,
      })
      .from(nfseServicos)
      .where(
        and(
          eq(nfseServicos.clienteId, clienteId),
          eq(nfseServicos.ambiente, ambiente),
          eq(nfseServicos.ativo, true),
          eq(nfseServicos.homologado, true),
          lte(nfseServicos.vigenciaInicio, hoje as never),
          or(
            isNull(nfseServicos.vigenciaFim),
            gte(nfseServicos.vigenciaFim, hoje as never),
          ),
        ),
      );

    if (!cliente || cliente.tipoPessoa !== 'PJ') {
      pend(
        'PRESTADOR_SEM_CNPJ',
        'O piloto atende somente prestadores com CNPJ.',
      );
    }
    if (!cliente?.municipio) {
      pend('MUNICIPIO_AUSENTE', 'Informe o município da empresa no cadastro.');
    }
    if (!config) {
      pend(
        'CONFIGURACAO_FISCAL_PENDENTE',
        'A contabilidade ainda precisa concluir a configuração fiscal do emissor.',
      );
    } else {
      if (
        !(config.inscricaoMunicipal || cliente?.im) &&
        config.perfilFiscal !== 'MEI'
      ) {
        pend('INSCRICAO_MUNICIPAL_AUSENTE', 'Informe a inscrição municipal.');
      }
      if (
        config.perfilFiscal === 'SIMPLES_ME_EPP' &&
        !config.regimeApuracaoSn
      ) {
        pend(
          'REGIME_APURACAO_SN_AUSENTE',
          'Informe o regime de apuração do Simples Nacional.',
        );
      }
      if (config.perfilFiscal === 'REGULAR') {
        pend(
          'PERFIL_SEM_COBERTURA',
          'O regime regular ainda não faz parte do piloto.',
        );
      }
      if (
        !(VERSOES_SERIALIZAVEIS as readonly string[]).includes(
          config.versaoLeiaute,
        )
      ) {
        pend(
          'VERSAO_DESATUALIZADA',
          `A versão ${config.versaoLeiaute} não é emitida. Atualize para 1.02.`,
        );
      } else if (
        ambiente !== 'SIMULACAO' &&
        (!pacoteParaVersao(config.versaoLeiaute, ambiente) ||
          !DESTINOS_OFICIAIS.some(
            (d) =>
              d.ambiente === ambiente &&
              d.versaoLeiaute === config.versaoLeiaute &&
              d.basePath !== null,
          ))
      ) {
        pend(
          'CONTRATO_OFICIAL_PENDENTE',
          `XSD e endpoint oficiais da versão ${config.versaoLeiaute} ainda não foram fixados para este ambiente.`,
        );
      }
      if (ambiente !== 'SIMULACAO' && !config.evidenciaHomologacao) {
        pend(
          'HOMOLOGACAO_SEM_EVIDENCIA',
          'Falta registrar a prova de homologação.',
        );
      }
    }
    if (servicos.length === 0) {
      pend(
        'SERVICO_NAO_HOMOLOGADO',
        'Nenhum serviço homologado está liberado.',
      );
    }
    if (ambiente !== 'SIMULACAO') {
      const [cert] = await this.database.db
        .select({ id: certificadosDigitais.id })
        .from(certificadosDigitais)
        .where(
          and(
            eq(certificadosDigitais.clienteId, clienteId),
            eq(certificadosDigitais.status, 'ATIVO'),
            gt(certificadosDigitais.validadeFim, sql`now()` as never),
          ),
        )
        .limit(1);
      if (!cert) {
        pend(
          'CERTIFICADO_INVALIDO',
          'Certificado digital A1 ausente ou vencido.',
        );
      }
    }
    const transmissao = ambiente === 'PRODUCAO' && transmissaoGlobalAtiva();
    if (ambiente === 'PRODUCAO' && !transmissao) {
      pend(
        'TRANSMISSAO_DESLIGADA',
        'A transmissão em produção está desligada.',
      );
    }
    return {
      ambiente,
      transmissao_ativa: transmissao,
      pronto: pendencias.length === 0,
      pendencias,
      servicos,
    };
  }
}
