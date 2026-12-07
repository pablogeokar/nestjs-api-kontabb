import { createHash } from 'node:crypto';
import type { NfseAmbiente, NfsePerfilFiscal } from '../nfse.constants';
import {
  assinarDps,
  verificarAssinaturaDps,
  type CredencialA1,
} from './dps-assinatura';
import type { DpsDados } from './dps-dados';
import { avaliarMatrizPiloto, type PendenciaDps } from './dps-matriz';
import { dataHoraBrasilia, serializarDpsV102 } from './dps-serializer-v102';
import { validarDpsXsd } from './dps-xsd.validator';
import { VERSOES_SERIALIZAVEIS } from './nfse-artefatos';

/** Snapshot gravado na confirmação (NfseEmissaoService). */
export interface SnapshotEmissao {
  prestador: {
    cnpj: string;
    inscricaoMunicipal: string | null;
    municipioEmissaoIbge: string;
    perfilFiscal: NfsePerfilFiscal;
    regimeApuracaoSn: number | null;
  };
  tomador: {
    tipo: 'CPF' | 'CNPJ';
    documento: string;
    nome: string;
    email?: string;
  };
  servico: {
    codigoTributacaoNacional: string;
    codigoTributacaoMunicipal: string | null;
    codigoNbs: string | null;
    aliquotaIss: string | null;
    retencaoIss: 'NAO_RETIDO' | 'RETIDO_TOMADOR';
    ibscbsCst: string | null;
    ibscbsClassTrib: string | null;
    ibscbsIndOp: string | null;
    descricao: string;
  };
  valores: { valorServico: string };
  competencia: string;
  leiaute: { versao: string };
  localPrestacaoIbge: string;
  serie: string;
  numeroDps: number;
}

export const VERSAO_APLICATIVO = 'Kontabb-NFSe-1.0';

export function montarDadosDps(
  s: SnapshotEmissao,
  p: { ambiente: NfseAmbiente; dpsId: string; agora: Date },
): DpsDados {
  const ibscbs =
    s.servico.ibscbsCst && s.servico.ibscbsClassTrib
      ? {
          cst: s.servico.ibscbsCst,
          cClassTrib: s.servico.ibscbsClassTrib,
          cIndOp: s.servico.ibscbsIndOp,
        }
      : null;
  return {
    ambiente: p.ambiente,
    versaoLeiaute: s.leiaute.versao,
    dpsId: p.dpsId,
    dhEmi: dataHoraBrasilia(p.agora),
    verAplic: VERSAO_APLICATIVO,
    serie: s.serie,
    numero: s.numeroDps,
    competencia: s.competencia,
    municipioEmissaoIbge: s.prestador.municipioEmissaoIbge,
    prestador: {
      cnpj: s.prestador.cnpj,
      inscricaoMunicipal: s.prestador.inscricaoMunicipal,
      perfilFiscal: s.prestador.perfilFiscal,
      regimeApuracaoSn: s.prestador.regimeApuracaoSn,
    },
    tomador: s.tomador,
    servico: {
      localPrestacaoIbge: s.localPrestacaoIbge,
      codigoTributacaoNacional: s.servico.codigoTributacaoNacional,
      codigoTributacaoMunicipal: s.servico.codigoTributacaoMunicipal,
      codigoNbs: s.servico.codigoNbs,
      descricao: s.servico.descricao,
    },
    valores: {
      valorServico: s.valores.valorServico,
      aliquotaIss: s.servico.aliquotaIss,
      retencaoIss: s.servico.retencaoIss,
    },
    ibscbs,
  };
}

export type ResultadoPreparacao =
  | {
      ok: true;
      xml: Buffer;
      sha256: string;
      pacoteXsd: string;
      versaoLeiaute: string;
    }
  | { ok: false; pendencias: PendenciaDps[] };

/**
 * Gera a DPS assinada e validada. Ordem: matriz do piloto, serialização da
 * versão, XSD da forma não assinada, assinatura, verificação sem ambiguidade
 * e XSD da forma final. Os bytes retornados não devem ser alterados até o
 * envio; o hash identifica o artefato.
 */
export async function prepararDps(
  dados: DpsDados,
  credencial: CredencialA1,
): Promise<ResultadoPreparacao> {
  if (
    !(VERSOES_SERIALIZAVEIS as readonly string[]).includes(dados.versaoLeiaute)
  ) {
    return {
      ok: false,
      pendencias: [
        {
          codigo: 'NFSE_VERSAO_DESATUALIZADA',
          campo: 'leiaute.versao',
          mensagem: `A versão ${dados.versaoLeiaute} não é emitida pelo Kontabb. Atualize a configuração para 1.02.`,
        },
      ],
    };
  }
  const pendencias = avaliarMatrizPiloto(dados);
  if (credencial.cnpj !== dados.prestador.cnpj) {
    pendencias.push({
      codigo: 'NFSE_CERTIFICADO_INVALIDO',
      campo: 'certificado',
      mensagem: 'O certificado não pertence ao prestador.',
    });
  }
  if (pendencias.length) return { ok: false, pendencias };

  const xml = serializarDpsV102(dados);
  const bruto = await validarDpsXsd(xml, dados.versaoLeiaute, dados.ambiente);
  if (!bruto.valido) {
    return {
      ok: false,
      pendencias: bruto.erros.slice(0, 20).map((mensagem) => ({
        codigo: 'NFSE_XSD_INVALIDO',
        campo: 'xml',
        mensagem,
      })),
    };
  }
  const assinado = assinarDps(xml, credencial);
  const verificacao = verificarAssinaturaDps(
    assinado,
    dados.dpsId,
    credencial.certificadoPem,
  );
  const final = await validarDpsXsd(
    assinado,
    dados.versaoLeiaute,
    dados.ambiente,
  );
  if (!verificacao.valida || !final.valido) {
    return {
      ok: false,
      pendencias: [
        {
          codigo: 'NFSE_ASSINATURA_INVALIDA',
          campo: 'xml',
          mensagem:
            verificacao.motivo ?? final.erros[0] ?? 'Falha na assinatura.',
        },
      ],
    };
  }
  const bytes = Buffer.from(assinado, 'utf8');
  return {
    ok: true,
    xml: bytes,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    pacoteXsd: bruto.pacote!,
    versaoLeiaute: dados.versaoLeiaute,
  };
}
