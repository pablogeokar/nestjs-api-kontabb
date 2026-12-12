import { XMLParser } from 'fast-xml-parser';
import type {
  ParsedDocumentoFiscal,
  ParsedParticipanteFiscal,
} from './dfe-document.parser';
import type { RelatorioIntegridadeDocumentoFiscal } from './dfe-document.integrity';
import { normalizeFiscalCnpj, normalizeFiscalCpf } from './fiscal-identifier';
import {
  asRecord,
  buildServiceItem,
  cents,
  digits,
  findRecordByKey,
  fiscalDate,
  formatCents,
  integrityCheck,
  money,
  rate,
  sumMoney,
  text,
  type ParsedNfseDados,
} from './nfse-webiss.parser';

const NFSE_NACIONAL_NAMESPACE = 'sped.fazenda.gov.br/nfse';

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
});

const UF_POR_CODIGO_IBGE: Record<string, string> = {
  '11': 'RO',
  '12': 'AC',
  '13': 'AM',
  '14': 'RR',
  '15': 'PA',
  '16': 'AP',
  '17': 'TO',
  '21': 'MA',
  '22': 'PI',
  '23': 'CE',
  '24': 'RN',
  '25': 'PB',
  '26': 'PE',
  '27': 'AL',
  '28': 'SE',
  '29': 'BA',
  '31': 'MG',
  '32': 'ES',
  '33': 'RJ',
  '35': 'SP',
  '41': 'PR',
  '42': 'SC',
  '43': 'RS',
  '50': 'MS',
  '51': 'MT',
  '52': 'GO',
  '53': 'DF',
};

/** Indica se o XML usa o leiaute da NFS-e Nacional (SPED/ADN). */
export function isNfseNacionalXml(xml: string): boolean {
  return (
    xml.includes(NFSE_NACIONAL_NAMESPACE) && /<(?:\w+:)?infNFSe[\s>]/.test(xml)
  );
}

/**
 * Converte uma NFS-e Nacional (leiaute 1.x, `NFSe/infNFSe/DPS/infDPS`) para o
 * contrato canônico da importação fiscal. Decimais permanecem como texto.
 * Campos que o padrão nacional não possui (código de verificação, CNAE)
 * ficam vazios. A chave de acesso é o Id da NFS-e sem o prefixo `NFS`.
 */
export function parseNfseNacionalXml(
  xml: string,
): ParsedDocumentoFiscal | null {
  if (!xml.trim() || /<!DOCTYPE\b|<!ENTITY\b/i.test(xml)) return null;
  let parsed: unknown;
  try {
    parsed = parser.parse(xml) as unknown;
  } catch {
    return null;
  }
  const inf = findRecordByKey(parsed, 'infNFSe');
  if (!inf) return null;
  const dps = asRecord(asRecord(inf.DPS)?.infDPS);
  if (!dps) return null;

  // 1.01: chave numérica; 1.02 (NT 009, item 2.17) e CNPJ alfanumérico
  // admitem letras. Após o formato, a chave é tratada como opaca.
  const chave = /^NFS([0-9A-Z]{50})$/.exec(text(inf['@_Id']))?.[1] ?? '';
  const numeroDocumento = text(inf.nNFSe);
  const statusProcessamento = text(inf.cStat);
  if (
    !chave ||
    !/^\d{1,13}$/.test(numeroDocumento) ||
    (statusProcessamento &&
      statusProcessamento !== '100' &&
      statusProcessamento !== '101') ||
    text(dps.tpAmb) === '2'
  ) {
    return null;
  }

  const emit = asRecord(inf.emit);
  const prestadorDps = asRecord(dps.prest);
  const prestador = parseParticipante(emit, asRecord(emit?.enderNac));
  if (!prestador) return null;

  const tomadorXml = asRecord(dps.toma);
  const tomador = tomadorXml
    ? parseParticipante(tomadorXml, null, tomadorXml)
    : null;

  const dataEmissaoValue = text(dps.dhEmi) || text(inf.dhProc);
  const dataEmissao = new Date(dataEmissaoValue);
  const dataEmissaoFiscal = fiscalDate(dataEmissaoValue);
  const competencia = fiscalDate(text(dps.dCompet));
  if (
    Number.isNaN(dataEmissao.getTime()) ||
    !dataEmissaoFiscal ||
    !competencia
  ) {
    return null;
  }

  const servico = asRecord(dps.serv);
  const cServ = asRecord(servico?.cServ);
  const valoresDps = asRecord(dps.valores);
  const valoresInf = asRecord(inf.valores);
  const tribMun = asRecord(asRecord(valoresDps?.trib)?.tribMun);
  const tribFed = asRecord(asRecord(valoresDps?.trib)?.tribFed);
  const piscofins = asRecord(tribFed?.piscofins);

  const cTribNac = digits(cServ?.cTribNac);
  const valorServicos = money(asRecord(valoresDps?.vServPrest)?.vServ);
  if (!/^\d{6}$/.test(cTribNac) || !valorServicos) return null;

  const valorDeducoes = money(asRecord(valoresDps?.vDedRed)?.vDR, '0.00');
  const descontoIncondicionado = money(
    asRecord(valoresDps?.vDescCondIncond)?.vDescIncond,
    '0.00',
  );
  const baseCalculada = formatCents(
    cents(valorServicos) - cents(valorDeducoes) - cents(descontoIncondicionado),
  );
  const baseCalculoIss = money(valoresInf?.vBC, baseCalculada);
  const aliquotaIss =
    rate(valoresInf?.pAliqAplic) || rate(tribMun?.pAliq) || '0.0000';
  const valorIss = money(
    valoresInf?.vISSQN,
    calcularIss(baseCalculoIss, aliquotaIss),
  );

  const tpRetIssqn = text(tribMun?.tpRetISSQN);
  const issRetido = tpRetIssqn === '2' || tpRetIssqn === '3';
  const pisCofinsRetido = text(piscofins?.tpRetPisCofins) === '1';
  const valorPis = money(piscofins?.vPis, '0.00');
  const valorCofins = money(piscofins?.vCofins, '0.00');
  const valorInss = money(tribFed?.vRetCP, '0.00');
  const valorIr = money(tribFed?.vRetIRRF, '0.00');
  const valorCsll = money(tribFed?.vRetCSLL, '0.00');
  const retencoesFederais = sumMoney([
    pisCofinsRetido ? valorPis : '0',
    pisCofinsRetido ? valorCofins : '0',
    valorInss,
    valorIr,
    valorCsll,
  ]);
  const valorIssRetido = issRetido ? valorIss : '0.00';
  const liquidoCalculado = formatCents(
    cents(valorServicos) -
      cents(descontoIncondicionado) -
      cents(retencoesFederais) -
      cents(valorIssRetido),
  );
  const valorLiquidoNfse = money(valoresInf?.vLiq, liquidoCalculado);

  const regime = asRecord(prestadorDps?.regTrib);
  const opSimpNac = text(regime?.opSimpNac);
  const municipioPrestador = digits(asRecord(emit?.enderNac)?.cMun);
  const municipioIncidencia =
    digits(inf.cLocIncid) || digits(dps.cLocEmi) || municipioPrestador;
  const municipioPrestacao =
    digits(asRecord(servico?.locPrest)?.cLocPrestacao) || municipioIncidencia;
  if (!/^\d{7}$/.test(municipioIncidencia)) return null;

  const contatoTomador = tomadorXml ?? {};
  const nfseDados: ParsedNfseDados = {
    provedor: 'NACIONAL',
    versaoAbrasf: '',
    codigoVerificacao: '',
    competencia,
    municipioIncidencia,
    municipioPrestacao,
    municipioPrestador,
    regimeEspecialTributacao: text(regime?.regEspTrib),
    optanteSimplesNacional: opSimpNac === '2' || opSimpNac === '3',
    exigibilidadeIss: exigibilidade(text(tribMun?.tribISSQN), tribMun),
    issRetido,
    itemListaServico: cTribNac.slice(0, 4),
    cnae: '',
    codigoTributacaoMunicipio: text(cServ?.cTribMun) || cTribNac.slice(4),
    inscricaoMunicipalPrestador: text(prestadorDps?.IM) || text(emit?.IM),
    nomeFantasiaPrestador: '',
    telefonePrestador: text(emit?.fone) || text(prestadorDps?.fone),
    emailPrestador: text(emit?.email) || text(prestadorDps?.email),
    inscricaoMunicipalTomador: text(contatoTomador.IM),
    telefoneTomador: text(contatoTomador.fone),
    emailTomador: text(contatoTomador.email),
    dataHoraEmissao: dataEmissaoValue,
    incentivoFiscal: false,
    valorPis,
    valorCofins,
    valorInss,
    valorIr,
    valorCsll,
    outrasRetencoes: '0.00',
    valorServicos,
    baseCalculoIss,
    aliquotaIss,
    valorIss,
    valorIssRetido,
    valorLiquidoNfse,
    valorDeducoes,
    descontoIncondicionado,
    retencoesFederais,
    outrasInformacoes: text(asRecord(servico?.infoCompl)?.xInfComp),
    discriminacao: text(cServ?.xDescServ),
    cancelada: false,
    substituida: false,
    dataHoraCancelamento: '',
    codigoCancelamento: '',
    motivoCancelamento: '',
    nfseSubstituidora: '',
    codigoTributacaoNacional: cTribNac,
    codigoNbs: text(cServ?.cNBS),
    numeroDfse: text(inf.nDFSe),
    chaveSubstituida: /^[0-9A-Z]{50}$/.test(
      text(asRecord(dps.subst)?.chSubstda),
    )
      ? text(asRecord(dps.subst)?.chSubstda)
      : undefined,
  };

  const item = { ...buildServiceItem(nfseDados), cnae: null };
  return {
    chaveAcesso: chave,
    nsu: 0,
    tipoDocumento: 'NFSE',
    modelo: 'NFSE',
    serie: '',
    numeroDocumento,
    emitenteCnpjCpf: prestador.cnpjCpf,
    emitenteRazaoSocial: prestador.nome,
    destinatarioCnpjCpf: tomador?.cnpjCpf ?? '',
    destinatarioRazaoSocial: tomador?.nome ?? '',
    emitente: prestador,
    destinatario: tomador,
    tomador,
    dataEmissao,
    dataEmissaoFiscal,
    dataEntradaSaida: null,
    dataEntradaSaidaFiscal: null,
    modalidadeFrete: null,
    valorTotal: valorServicos,
    tpNfXml: '1',
    situacao: 'AUTORIZADA',
    participantesCnpjCpf: tomador
      ? [prestador.cnpjCpf, tomador.cnpjCpf]
      : [prestador.cnpjCpf],
    itens: [item],
    quantidadeItensDeclarada: 1,
    icmsTot: null,
    pisCofinsTotais: null,
    informacoesComplementares: {
      contribuinte: nfseDados.outrasInformacoes,
      fisco: '',
    },
    documentosReferenciados: [],
    integridade: conferirIntegridade(nfseDados),
    cteEscrituracao: null,
    nfseDados,
    xmlContent: xml,
  };
}

/** Converte `tribISSQN` nacional para a codificação de exigibilidade ABRASF. */
function exigibilidade(
  tribIssqn: string,
  tribMun: Record<string, unknown> | null,
) {
  const suspensao = text(asRecord(tribMun?.exigSusp)?.tpSusp);
  if (suspensao === '1') return '6';
  if (suspensao === '2') return '7';
  switch (tribIssqn) {
    case '2':
      return '5';
    case '3':
      return '4';
    case '4':
      return '2';
    default:
      return '1';
  }
}

function calcularIss(base: string, aliquota: string) {
  const [inteiro, fracao = ''] = aliquota.split('.');
  const basisPoints =
    BigInt(inteiro || '0') * 10_000n +
    BigInt(fracao.padEnd(4, '0').slice(0, 4));
  const bruto = cents(base) * basisPoints;
  return formatCents((bruto + 500_000n) / 1_000_000n);
}

function conferirIntegridade(
  nfse: ParsedNfseDados,
): RelatorioIntegridadeDocumentoFiscal {
  const tolerance = 2n;
  const base =
    cents(nfse.valorServicos) -
    cents(nfse.valorDeducoes) -
    cents(nfse.descontoIncondicionado);
  const checks = [
    integrityCheck(
      'BASE_CALCULO_ISS',
      cents(nfse.baseCalculoIss),
      base,
      tolerance,
    ),
    integrityCheck(
      'VALOR_ISS',
      cents(nfse.valorIss),
      cents(calcularIss(nfse.baseCalculoIss, nfse.aliquotaIss)),
      tolerance,
    ),
    integrityCheck(
      'VALOR_LIQUIDO_NFSE',
      cents(nfse.valorLiquidoNfse),
      cents(nfse.valorServicos) -
        cents(nfse.descontoIncondicionado) -
        cents(nfse.retencoesFederais) -
        cents(nfse.valorIssRetido),
      tolerance,
    ),
  ];
  const divergencias = checks.filter((item) => item.status === 'DIVERGENTE');
  return {
    status: divergencias.length > 0 ? 'DIVERGENTE' : 'CONFORME',
    tolerancia: '0.02',
    quantidadeItensDeclarada: 1,
    quantidadeItensProcessada: 1,
    valorDocumentoComparadoComSomaProdutos: false,
    verificacoes: checks,
    divergencias,
  };
}

/**
 * `emit` possui `enderNac` direto; `toma` possui `end` com `endNac` e os
 * logradouros ao lado. Ambos expõem CNPJ/CPF e xNome.
 */
function parseParticipante(
  dados: Record<string, unknown> | null,
  enderEmit: Record<string, unknown> | null,
  tomador?: Record<string, unknown>,
): ParsedParticipanteFiscal | null {
  const cnpj = normalizeFiscalCnpj(text(dados?.CNPJ));
  const cpf = normalizeFiscalCpf(text(dados?.CPF));
  const id = cnpj || cpf;
  if (!id) return null;
  const end = tomador ? asRecord(tomador.end) : null;
  const nacional = tomador ? asRecord(end?.endNac) : enderEmit;
  const logradouro = tomador ? end : enderEmit;
  const codMun = digits(nacional?.cMun);
  return {
    cnpjCpf: id,
    cnpj,
    cpf,
    nome: text(dados?.xNome),
    ie: '',
    uf: (
      text(nacional?.UF) ||
      UF_POR_CODIGO_IBGE[codMun.slice(0, 2)] ||
      ''
    ).toUpperCase(),
    codMun,
    endereco: text(logradouro?.xLgr),
    numero: text(logradouro?.nro),
    complemento: text(logradouro?.xCpl),
    bairro: text(logradouro?.xBairro),
    cep: digits(nacional?.CEP),
    suframa: '',
    codPais: '',
    pais: '',
  };
}
