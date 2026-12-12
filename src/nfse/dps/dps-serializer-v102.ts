import { NFSE_NAMESPACE } from './nfse-artefatos';
import type { DpsDados } from './dps-dados';
import { el, opt, serializar } from './xml-builder';

/** Mapeamentos explícitos de domínio (Anexo VI v1.04.02). */
const OP_SIMP_NAC = { REGULAR: '1', MEI: '2', SIMPLES_ME_EPP: '3' } as const;
const RET_ISSQN = { NAO_RETIDO: '1', RETIDO_TOMADOR: '2' } as const;
const TP_AMB = { PRODUCAO: '1', HOMOLOGACAO: '2', SIMULACAO: '2' } as const;

/** Decimal canônico do XSD (TSDec15V2): sem zeros à esquerda, 2 casas. */
export function decimalXsd(valor: string): string {
  if (!/^\d{1,13}(\.\d{1,2})?$/.test(valor)) {
    throw new Error(`Valor decimal inválido: ${valor}`);
  }
  const [inteiro, fracao = ''] = valor.split('.');
  const normal = `${BigInt(inteiro).toString()}.${fracao.padEnd(2, '0')}`;
  return normal === '0.00' ? '0.00' : normal;
}

/**
 * Serializa a DPS 1.02 na ordem das sequências do Anexo VI v1.04.02, para o
 * escopo do piloto (prestador emitente, tomador no Brasil, finNFSe = 0,
 * destinatário = tomador). Grupos fora do escopo nunca são emitidos.
 * Retorna UTF-8 sem declaração de prefixos e sem espaços entre tags.
 */
export function serializarDpsV102(d: DpsDados): string {
  if (d.versaoLeiaute !== '1.02') {
    throw new Error(`Serializador 1.02 recebeu versão ${d.versaoLeiaute}`);
  }
  const perfil = d.prestador.perfilFiscal;
  const regTrib = el('regTrib', [
    el('opSimpNac', OP_SIMP_NAC[perfil]),
    perfil === 'SIMPLES_ME_EPP' && d.prestador.regimeApuracaoSn
      ? el('regApTribSN', String(d.prestador.regimeApuracaoSn))
      : null,
    el('regEspTrib', '0'),
  ]);

  const prest = el('prest', [
    // E0121/E0128: emitente prestador não informa xNome nem endereço.
    el('CNPJ', d.prestador.cnpj),
    opt('IM', d.prestador.inscricaoMunicipal),
    regTrib,
  ]);

  const toma = el('toma', [
    el(d.tomador.tipo, d.tomador.documento),
    el('xNome', d.tomador.nome.trim()),
    opt('email', d.tomador.email),
  ]);

  const serv = el('serv', [
    el('locPrest', [el('cLocPrestacao', d.servico.localPrestacaoIbge)]),
    el('cServ', [
      el('cTribNac', d.servico.codigoTributacaoNacional),
      opt('cTribMun', d.servico.codigoTributacaoMunicipal),
      opt('cNBS', d.servico.codigoNbs),
      el('xDescServ', d.servico.descricao),
    ]),
  ]);

  const tribMun = el('tribMun', [
    // 1 = operação tributável (únicas operações do piloto).
    el('tribISSQN', '1'),
    el('tpRetISSQN', RET_ISSQN[d.valores.retencaoIss]),
    d.valores.aliquotaIss !== null
      ? el('pAliq', decimalXsd(d.valores.aliquotaIss))
      : null,
  ]);

  const valores = el('valores', [
    el('vServPrest', [el('vServ', decimalXsd(d.valores.valorServico))]),
    el('trib', [
      tribMun,
      // indTotTrib = 0: não informar valor estimado dos tributos (Dec. 8.264/2014).
      el('totTrib', [el('indTotTrib', '0')]),
    ]),
  ]);

  const ibscbs = d.ibscbs
    ? el('IBSCBS', [
        opt('cIndOp', d.ibscbs.cIndOp),
        el('valores', [
          el('trib', [
            el('CST', d.ibscbs.cst),
            el('cClassTrib', d.ibscbs.cClassTrib),
          ]),
        ]),
      ])
    : null;

  const infDPS = el(
    'infDPS',
    [
      el('tpAmb', TP_AMB[d.ambiente]),
      el('dhEmi', d.dhEmi),
      el('verAplic', d.verAplic),
      el('serie', String(Number(d.serie))),
      el('nDPS', String(d.numero)),
      el('dCompet', d.competencia),
      el('tpEmit', '1'),
      el('finNFSe', '0'),
      el('cLocEmi', d.municipioEmissaoIbge),
      prest,
      toma,
      // 0 = destinatário é o próprio tomador.
      el('indDest', '0'),
      serv,
      valores,
      ibscbs,
    ],
    { Id: d.dpsId },
  );

  return serializar(
    el('DPS', [infDPS], { xmlns: NFSE_NAMESPACE, versao: '1.02' }),
  );
}

/** dhEmi no fuso de Brasília (-03:00), sem milissegundos. */
export function dataHoraBrasilia(agora: Date): string {
  const local = new Date(agora.getTime() - 3 * 60 * 60 * 1000);
  return `${local.toISOString().slice(0, 19)}-03:00`;
}
