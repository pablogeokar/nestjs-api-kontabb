import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { XMLParser } from 'fast-xml-parser';

type Xml = Record<string, unknown>;

export interface CampoDanfse {
  rotulo: string;
  valor?: string;
  colunas?: number;
  destaque?: boolean;
}

export type LinhaDanfse = Array<CampoDanfse | null>;
export type BlocoDanfse = LinhaDanfse[] | string;

export interface OpcoesDanfse {
  cancelada: boolean;
  simulacao: boolean;
}

const parser = new XMLParser({
  ignoreAttributes: false,
  removeNSPrefix: true,
  parseTagValue: false,
  processEntities: true,
  htmlEntities: false,
});

export const ASSETS_DANFSE = join(__dirname, '../assets/nfse/danfse');

const { municipios } = JSON.parse(
  readFileSync(join(ASSETS_DANFSE, 'municipios-ibge.json'), 'utf8'),
) as { municipios: Record<string, [nome: string, uf: string]> };

function grupo(valor: unknown): Xml {
  return valor && typeof valor === 'object' && !Array.isArray(valor)
    ? (valor as Xml)
    : {};
}

function texto(valor: unknown): string {
  return typeof valor === 'string' ? valor : '';
}

function juntos(...valores: unknown[]): string {
  return valores.map(texto).filter(Boolean).join(' / ');
}

function lista(valor: unknown): unknown[] {
  return Array.isArray(valor) ? valor : [valor];
}

function localidade(codigo: unknown, nome?: unknown, uf?: unknown): string {
  const ibge = texto(codigo);
  const [nomeIbge, ufIbge] = municipios[ibge] ?? [];
  return juntos(texto(nome) || nomeIbge || ibge, texto(uf) || ufIbge);
}

function data(valor: unknown): string {
  return texto(valor)
    .replace(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}:\d{2}:\d{2}).*$/, '$3/$2/$1 $4')
    .replace(/^(\d{4})-(\d{2})-(\d{2})$/, '$3/$2/$1');
}

function documento(pessoa: Xml): string {
  return (
    texto(pessoa.CNPJ).replace(
      /^([0-9A-Z]{2})([0-9A-Z]{3})([0-9A-Z]{3})([0-9A-Z]{4})(\d{2})$/,
      '$1.$2.$3/$4-$5',
    ) ||
    texto(pessoa.CPF).replace(
      /^(\d{3})(\d{3})(\d{3})(\d{2})$/,
      '$1.$2.$3-$4',
    ) ||
    texto(pessoa.NIF)
  );
}

function decimal(valor: unknown): string {
  const valorXml = texto(valor);
  if (!/^-?\d+(\.\d+)?$/.test(valorXml)) return '';
  const [inteiro, fracao = ''] = valorXml.split('.');
  return `${inteiro.replace(/\B(?=(\d{3})+(?!\d))/g, '.')},${fracao.padEnd(2, '0')}`;
}

function moeda(valor: unknown): string {
  const numero = decimal(valor);
  return numero ? `R$ ${numero}` : '';
}

function percentual(valor: unknown): string {
  const numero = decimal(valor);
  return numero ? `${numero} %` : '';
}

function somaMonetaria(valores: unknown[], absoluto = false): string {
  const centavos = valores
    .map(texto)
    .filter((v) => /^-?\d+(\.\d{1,2})?$/.test(v));
  if (!centavos.length) return '';
  const soma = centavos.reduce((total, valor) => {
    const [inteiro, fracao = ''] = valor.replace(/^-/, '').split('.');
    const parcelas = BigInt(inteiro) * 100n + BigInt(fracao.padEnd(2, '0'));
    return total + (valor.startsWith('-') ? -parcelas : parcelas);
  }, 0n);
  const modulo = soma < 0n ? -soma : soma;
  const sinal = soma < 0n && !absoluto ? '-' : '';
  return moeda(
    `${sinal}${modulo / 100n}.${String(modulo % 100n).padStart(2, '0')}`,
  );
}

function descricao(codigo: unknown, opcoes: Record<string, string>): string {
  const valor = texto(codigo);
  return opcoes[valor] ?? valor;
}

function campo(rotulo: string, valor: unknown, colunas = 1): CampoDanfse {
  return { rotulo, valor: texto(valor), colunas };
}

function titulo(rotulo: string): CampoDanfse {
  return { rotulo, destaque: true };
}

const simples = {
  '1': 'Não optante',
  '2': 'Optante - Microempreendedor Individual (MEI)',
  '3': 'Optante - Microempresa ou Empresa de Pequeno Porte (ME/EPP)',
  '4': 'Optante Pendente',
};

function parte(nome: string, pessoa: Xml, semInscricao = false): LinhaDanfse[] {
  const end = grupo(pessoa.end);
  const nacional = { ...grupo(pessoa.enderNac), ...grupo(end.endNac) };
  const exterior = grupo(end.endExt);
  const endereco = { ...nacional, ...end };
  const cep = texto(nacional.CEP).replace(
    /^(\d{2})(\d{3})(\d{3})$/,
    '$1.$2-$3',
  );
  return [
    [
      titulo(nome),
      campo('CNPJ / CPF / NIF', documento(pessoa)),
      semInscricao ? null : campo('Indicador Municipal (Inscrição)', pessoa.IM),
      campo(
        'Telefone',
        texto(pessoa.fone).replace(/^(\d{2})(\d{4,5})(\d{4})$/, '($1) $2-$3'),
      ),
    ],
    [
      campo('Nome / Nome Empresarial', pessoa.xNome, 2),
      campo(
        'Município / Sigla UF',
        localidade(
          nacional.cMun,
          exterior.xCidade,
          nacional.UF ?? exterior.xEstProvReg,
        ),
      ),
      campo(
        'Código IBGE / CEP',
        juntos(nacional.cMun, cep || exterior.cEndPost),
      ),
    ],
    [
      campo(
        'Endereço',
        [endereco.xLgr, endereco.nro, endereco.xCpl, endereco.xBairro]
          .map(texto)
          .filter(Boolean)
          .join(', '),
        2,
      ),
      campo('E-mail', pessoa.email, 2),
    ],
  ];
}

function nota(rotulo: string, valor: unknown): string {
  return texto(valor) ? `${rotulo}: ${texto(valor)}` : '';
}

function tributosAproximados(total: Xml): string {
  const rotulo = 'Totais Aproximados dos Tributos cfe. Lei nº 12.741/2012';
  const sn = percentual(total.pTotTribSN);
  if (sn) return nota(rotulo, nota('Alíquota no Simples Nacional', sn));
  const valores = grupo(total.vTotTrib);
  const percentuais = grupo(total.pTotTrib);
  const partes = [
    nota(
      'Federais',
      moeda(valores.vTotTribFed) || percentual(percentuais.pTotTribFed),
    ),
    nota(
      'Estaduais',
      moeda(valores.vTotTribEst) || percentual(percentuais.pTotTribEst),
    ),
    nota(
      'Municipais',
      moeda(valores.vTotTribMun) || percentual(percentuais.pTotTribMun),
    ),
  ];
  return nota(rotulo, partes.filter(Boolean).join('; ') || '-');
}

function detalhesImovel(rotulo: string, imovel: Xml): string[] {
  const end = grupo(imovel.end);
  return [
    nota(`${rotulo} - Cód. Obra`, imovel.cObra),
    nota(`${rotulo} - CIB`, imovel.cCIB),
    nota(`${rotulo} - CEP`, end.CEP),
    nota(`${rotulo} - CEP Ext.`, grupo(end.endExt).cEndPost),
    nota('Insc. Imob.', imovel.inscImobFisc),
  ];
}

export function dadosDanfse(xml: Buffer, opcoes: OpcoesDanfse) {
  const conteudo = xml.toString('utf8');
  if (/<!DOCTYPE|<!ENTITY/i.test(conteudo)) throw new Error('XML inválido.');
  const inf = grupo(grupo(grupo(parser.parse(conteudo)).NFSe).infNFSe);
  const dps = grupo(grupo(inf.DPS).infDPS);
  const chave = texto(inf['@_Id']).replace(/^NFS/, '');
  if (!chave || !Object.keys(dps).length) {
    throw new Error('XML não é uma NFS-e Nacional.');
  }

  const prest = grupo(dps.prest);
  const emit = grupo(inf.emit);
  const toma = grupo(dps.toma);
  const interm = grupo(dps.interm);
  const tipoEmitente = texto(dps.tpEmit);
  const prestador =
    tipoEmitente === '1' || !tipoEmitente ? { ...prest, ...emit } : prest;
  const tomador = tipoEmitente === '2' ? { ...toma, ...emit } : toma;
  const intermediario = tipoEmitente === '3' ? { ...interm, ...emit } : interm;
  const reg = grupo(prest.regTrib);
  const serv = grupo(dps.serv);
  const codServico = grupo(serv.cServ);
  const locPrest = grupo(serv.locPrest);
  const dpsIbs = grupo(dps.IBSCBS);
  const dest = grupo(dps.dest ?? dpsIbs.dest);
  const indDest = texto(dps.indDest ?? dpsIbs.indDest);

  const valores = grupo(inf.valores);
  const declarados = grupo(dps.valores);
  const descontos = grupo(declarados.vDescCondIncond);
  const ajustes = grupo(declarados.vAjusteBC);
  const trib = grupo(declarados.trib);
  const iss = grupo(trib.tribMun);
  const suspensao = grupo(iss.exigSusp);
  const federal = grupo(trib.tribFed);
  const pisCofins = grupo(federal.piscofins);
  const pisCofinsRetidos = pisCofins.tpRetPisCofins === '1';

  const ibs = grupo(inf.IBSCBS);
  const valoresIbs = grupo(ibs.valores);
  const ajusteIbs = valoresIbs.vCalcAjusteBCIBSCBS ?? valoresIbs.vCalcReeRepRes;
  const totalIbsCbs = grupo(ibs.totCIBS);
  const totalIbs = grupo(totalIbsCbs.gIBS);
  const vCbs = grupo(totalIbsCbs.gCBS).vCBS;
  const ufIbs = grupo(valoresIbs.uf);
  const munIbs = grupo(valoresIbs.mun);
  const fedIbs = grupo(valoresIbs.fed);
  const dpsTribIbs = grupo(grupo(dpsIbs.valores).trib);
  const simplesIbs = grupo(totalIbsCbs.gTribSN);
  const info = grupo(serv.infoCompl);

  const identificacao: LinhaDanfse[] = [
    [campo('CHAVE DE ACESSO DA NFS-e', chave, 3)],
    [
      campo('NÚMERO DA NFS-e', inf.nNFSe),
      campo('COMPETÊNCIA DA NFS-e', data(dps.dCompet)),
      campo('DATA E HORA DA EMISSÃO DA NFS-e', data(inf.dhProc)),
    ],
    [
      campo('NÚMERO DA DPS', dps.nDPS),
      campo('SÉRIE DA DPS', dps.serie),
      campo('DATA E HORA DA EMISSÃO DA DPS', data(dps.dhEmi)),
    ],
    [
      {
        ...campo(
          'EMITENTE DA NFS-e',
          descricao(tipoEmitente, {
            '1': 'Prestador',
            '2': 'Tomador',
            '3': 'Intermediário',
          }),
        ),
        destaque: true,
      },
      campo(
        'SITUAÇÃO DA NFS-e',
        opcoes.cancelada
          ? 'NFS-e cancelada'
          : descricao(inf.cStat, {
              '100': 'NFS-e Gerada',
              '102': 'NFS-e de Decisão Judicial',
              '103': 'NFS-e Avulsa',
              '107': 'NFS-e MEI',
            }),
      ),
      campo(
        'FINALIDADE',
        descricao(dps.finNFSe, {
          '0': 'NFS-e regular',
          '1': 'NFS-e de crédito',
          '2': 'NFS-e de débito',
        }),
      ),
    ],
  ];

  const partes: BlocoDanfse[] = [
    [
      ...parte('PRESTADOR / FORNECEDOR', prestador),
      [
        campo(
          'Simples Nacional na Data de Competência',
          descricao(reg.opSimpNac, simples),
        ),
        campo(
          'Regime de Apuração Tributária pelo SN',
          descricao(reg.regApTribSN, {
            '1': 'Regime de apuração dos tributos federais e municipal pelo Simples Nacional',
            '2': 'Tributos federais pelo Simples Nacional e ISSQN fora do Simples Nacional',
            '3': 'Tributos federais e municipais fora do Simples Nacional',
          }),
          2,
        ),
        campo(
          'Reg. Apur. pelo SN para IBS/CBS',
          descricao(reg.regApIBSCBSSN, {
            '1': 'IBS e CBS apurados pelo Simples Nacional',
            '2': 'CBS pelo Simples Nacional e IBS pelo regime regular',
            '3': 'IBS e CBS apurados pelo regime regular',
          }),
        ),
      ],
    ],
    Object.keys(tomador).length
      ? parte('TOMADOR / ADQUIRENTE', tomador)
      : 'TOMADOR/ADQUIRENTE DA OPERAÇÃO NÃO IDENTIFICADO NA NFS-e',
    indDest === '0' && Object.keys(tomador).length
      ? 'O DESTINATÁRIO É O PRÓPRIO TOMADOR/ADQUIRENTE DA OPERAÇÃO'
      : Object.keys(dest).length
        ? parte('DESTINATÁRIO DA OPERAÇÃO', dest, true)
        : 'DESTINATÁRIO DA OPERAÇÃO NÃO IDENTIFICADO NA NFS-e',
    Object.keys(intermediario).length
      ? parte('INTERMEDIÁRIO DA OPERAÇÃO', intermediario)
      : 'INTERMEDIÁRIO DA OPERAÇÃO NÃO IDENTIFICADO NA NFS-e',
  ];

  const codigoNac = texto(codServico.cTribNac);
  const atividade = descricao(texto(codServico.cAtvSN).replace(/^0/, ''), {
    '7': 'Serviços e cessões com incidência do ISS tributados exclusivamente pelo Anexo III',
    '8': 'Serviços contábeis com ISS fixo em guia do município - Anexo III',
    '9': 'Prestação de serviços sujeitos ao Fator R - Anexo III ou V',
    '10': 'Transporte municipal de passageiros (subitem 16.01 da LC 116/2003) - Anexo III',
    '11': 'Locação de bens móveis e demais operações sem incidência de ISS - Anexo III',
    '12': 'Construção civil (subitens 7.02 e 7.05 da LC 116/2003) - Anexo III',
    '13': 'Construção civil (subitens 7.02 e 7.05 da LC 116/2003) - Anexo IV',
    '14': 'Prestação de serviços - Anexo IV',
    '90': 'Operações não tributadas',
    '99': 'Operações não tributadas',
  });
  const servico: LinhaDanfse[] = [
    [
      titulo('SERVIÇO PRESTADO'),
      campo(
        'Código de Tributação Nacional/Municipal',
        juntos(
          codigoNac.replace(/^(\d{2})(\d{2})(\d{2})$/, '$1.$2.$3') || '-',
          texto(codServico.cTribMun) || '-',
        ),
      ),
      campo(
        'Código da NBS',
        texto(codServico.cNBS).replace(
          /^(\d)(\d{4})(\d{2})(\d{2})$/,
          '$1.$2.$3.$4',
        ),
      ),
      campo(
        'Local da Prestação / Sigla UF / País',
        juntos(
          localidade(locPrest.cLocPrestacao, inf.xLocPrestacao),
          locPrest.cPaisPrestacao,
        ),
      ),
    ],
  ];
  if (inf.xTribMun || inf.xTribNac)
    servico.push([campo('', inf.xTribMun || inf.xTribNac, 4)]);
  if (atividade)
    servico.push([
      campo('Código da Atividade do Simples Nacional', atividade, 4),
    ]);

  const municipal: LinhaDanfse[] = [
    [
      titulo('TRIBUTAÇÃO MUNICIPAL (ISSQN)'),
      campo(
        'Tipo de Tributação do ISSQN',
        descricao(iss.tribISSQN, {
          '1': 'Operação Tributável',
          '2': 'Imunidade',
          '3': 'Exportação de Serviço',
          '4': 'Não Incidência',
        }),
      ),
      campo(
        'Município / Sigla UF / País de Incidência do ISSQN',
        juntos(localidade(inf.cLocIncid, inf.xLocIncid), iss.cPaisResult),
        2,
      ),
    ],
  ];
  if (
    (texto(reg.regEspTrib) && reg.regEspTrib !== '0') ||
    iss.tpImunidade ||
    iss.exigSusp
  ) {
    municipal.push([
      campo(
        'Regime Especial de Tributação do ISSQN',
        descricao(reg.regEspTrib, {
          '0': 'Nenhum',
          '1': 'Ato Cooperado',
          '2': 'Estimativa',
          '3': 'Microempresa Municipal',
          '4': 'Notário ou Registrador',
          '5': 'Profissional Autônomo',
          '6': 'Sociedade de Profissionais',
          '9': 'Outros',
        }),
      ),
      campo(
        'Tipo de Imunidade do ISSQN',
        descricao(iss.tpImunidade, {
          '0': 'Tipo não informado na origem',
          '1': 'Patrimônio, renda ou serviços dos entes públicos',
          '2': 'Templos de qualquer culto',
          '3': 'Partidos, sindicatos, instituições de educação e assistência social',
          '4': 'Livros, jornais, periódicos e papel destinado à impressão',
          '5': 'Fonogramas e videofonogramas musicais brasileiros',
        }),
      ),
      campo(
        'Suspensão da Exigibilidade do ISSQN',
        descricao(suspensao.tpSusp, {
          '1': 'Decisão Judicial',
          '2': 'Processo Administrativo',
        }),
      ),
      campo('Número Processo Suspensão', suspensao.nProcesso),
    ]);
  }
  const ajusteIss =
    moeda(ajustes.vAjusteBCISSQN) ||
    somaMonetaria([valores.vCalcAjusteBCISSQN ?? valores.vCalcDR, ajusteIbs]);
  if (valores.tpBM || valores.vCalcBM || ajusteIss || descontos.vDescIncond) {
    municipal.push([
      campo(
        'Benefício Municipal',
        descricao(valores.tpBM, {
          '1': 'Isenção',
          '2': 'Redução percentual da Base de Cálculo',
          '3': 'Redução em reais da Base de Cálculo',
          '4': 'Alíquota Diferenciada',
        }),
      ),
      campo('Cálculo do BM', moeda(valores.vCalcBM ?? grupo(iss.BM).vRedBCBM)),
      campo('Total de Ajustes (Deduções/Reduções)', ajusteIss),
      campo('Desconto Incondicionado', moeda(descontos.vDescIncond)),
    ]);
  }
  municipal.push([
    campo('BC ISSQN', moeda(valores.vBC)),
    campo('Alíquota Aplicada', percentual(valores.pAliqAplic)),
    campo(
      'Retenção do ISSQN',
      descricao(iss.tpRetISSQN, {
        '1': 'Não Retido',
        '2': 'Retido pelo Tomador',
        '3': 'Retido pelo Intermediário',
      }),
    ),
    campo('ISSQN Apurado', moeda(valores.vISSQN)),
  ]);

  const tributacaoFederal: LinhaDanfse[] = [
    [
      titulo('TRIBUTAÇÃO FEDERAL (EXCETO CBS)'),
      campo('IRRF', moeda(federal.vRetIRRF)),
      campo('Contribuição Previdenciária - Retida', moeda(federal.vRetCP)),
      campo(
        'Contribuições Sociais - Retidas',
        pisCofinsRetidos
          ? somaMonetaria([federal.vRetCSLL, pisCofins.vPis, pisCofins.vCofins])
          : moeda(federal.vRetCSLL),
      ),
    ],
  ];
  if ((texto(dps.dCompet) || texto(inf.dhProc)) < '2027') {
    tributacaoFederal.push([
      campo(
        'PIS - Débito Apuração Própria',
        moeda(pisCofinsRetidos ? '0' : pisCofins.vPis),
      ),
      campo(
        'COFINS - Débito Apuração Própria',
        moeda(pisCofinsRetidos ? '0' : pisCofins.vCofins),
      ),
      campo(
        'Descrição Contrib. Sociais - Retidas',
        descricao(pisCofins.tpRetPisCofins, {
          '0': 'PIS/COFINS/CSLL Não Retidos',
          '1': 'PIS/COFINS Retidos',
          '2': 'PIS/COFINS Não Retidos',
          '3': 'PIS/COFINS/CSLL Retidos',
          '4': 'PIS/COFINS Retidos, CSLL Não Retido',
          '5': 'PIS Retido, COFINS/CSLL Não Retidos',
          '6': 'COFINS Retido, PIS/CSLL Não Retidos',
          '7': 'PIS Não Retido, COFINS/CSLL Retidos',
          '8': 'PIS/COFINS Não Retidos, CSLL Retido',
          '9': 'COFINS Não Retido, PIS/CSLL Retidos',
        }),
        2,
      ),
    ]);
  }

  const tributacaoIbs: LinhaDanfse[] = [
    [
      titulo('TRIBUTAÇÃO IBS / CBS'),
      campo('CST / cClassTrib', juntos(dpsTribIbs.CST, dpsTribIbs.cClassTrib)),
      campo(
        'Indicador de Operação / Código IBGE Incidência / Município Incidência / Sigla UF',
        juntos(
          dpsIbs.cIndOp,
          ibs.cLocalidadeIncid,
          localidade(ibs.cLocalidadeIncid, ibs.xLocalidadeIncid),
        ),
        2,
      ),
    ],
    [
      campo(
        'Ajustes da Base de Cálculo',
        Object.keys(valoresIbs).length
          ? somaMonetaria(
              [
                descontos.vDescIncond,
                ajusteIbs,
                valores.vISSQN,
                pisCofins.vPis,
                pisCofins.vCofins,
                ajustes.vAjusteBCIBSCBSComExt,
              ],
              true,
            )
          : '',
      ),
      campo('Base de Cálculo Após Ajustes', moeda(valoresIbs.vBC)),
      campo(
        'Red. Alíquota IBS / Red. Alíquota CBS',
        juntos(
          percentual(ufIbs.pRedAliqUF) || '-',
          percentual(munIbs.pRedAliqMun) || '-',
          percentual(fedIbs.pRedAliqCBS) || '-',
        ),
      ),
      campo(
        'Alíquota - IBS UF / IBS Mun',
        juntos(
          percentual(ufIbs.pIBSUF) || '-',
          percentual(munIbs.pIBSMun) || '-',
        ),
      ),
    ],
    [
      campo('Alíq. Efetiva Municipal - IBS', percentual(munIbs.pAliqEfetMun)),
      campo(
        'Valor Apurado Municipal - IBS',
        moeda(grupo(totalIbs.gIBSMunTot).vIBSMun),
      ),
      campo('Alíq. Efetiva Estadual - IBS', percentual(ufIbs.pAliqEfetUF)),
      campo(
        'Valor Apurado Estadual - IBS',
        moeda(grupo(totalIbs.gIBSUFTot).vIBSUF),
      ),
    ],
    [
      campo('Valor Total Apurado - IBS', moeda(totalIbs.vIBSTot)),
      campo('Alíquota - CBS', percentual(fedIbs.pCBS)),
      campo('Alíquota Efetiva - CBS', percentual(fedIbs.pAliqEfetCBS)),
      campo('Valor Total Apurado - CBS', moeda(vCbs)),
    ],
  ];

  const totais: BlocoDanfse[] = [
    iss.tribISSQN === '4'
      ? 'TRIBUTAÇÃO MUNICIPAL (ISSQN) - OPERAÇÃO NÃO SUJEITA AO ISSQN'
      : municipal,
    tributacaoFederal,
    tributacaoIbs,
  ];
  if (
    reg.opSimpNac === '2' ||
    reg.opSimpNac === '3' ||
    reg.opSimpNac === '4' ||
    Object.keys(simplesIbs).length ||
    valoresIbs.vReceitaBrutaSN
  ) {
    const bloco: LinhaDanfse[] = [
      [
        titulo('SIMPLES NACIONAL'),
        campo(
          'Receita Bruta no Simples Nacional',
          moeda(valoresIbs.vReceitaBrutaSN),
        ),
      ],
    ];
    if (Object.keys(simplesIbs).length) {
      bloco.push([
        campo(
          'Alíq. Total do IBS no Simples Nacional',
          percentual(simplesIbs.pIBSSN),
        ),
        campo(
          'Valor Apurado do IBS no Simples Nacional',
          moeda(simplesIbs.vIBSSN),
        ),
        campo(
          'Alíq. da CBS no Simples Nacional',
          percentual(simplesIbs.pCBSSN),
        ),
        campo(
          'Valor Apurado da CBS no Simples Nacional',
          moeda(simplesIbs.vCBSSN),
        ),
      ]);
    }
    totais.push(bloco);
  }
  totais.push([
    [
      titulo('VALOR TOTAL DA NFS-e'),
      campo(
        'VALOR DA OPERAÇÃO / SERVIÇO',
        moeda(grupo(declarados.vServPrest).vServ),
      ),
      campo('Desconto Incondicionado', moeda(descontos.vDescIncond)),
      campo('Desconto Condicionado', moeda(descontos.vDescCond)),
    ],
    [
      campo('Total das Retenções (ISSQN / Federais)', moeda(valores.vTotalRet)),
      campo('VALOR LÍQUIDO DA NFS-e', moeda(valores.vLiq)),
      campo('Total do IBS/CBS', somaMonetaria([totalIbs.vIBSTot, vCbs])),
      {
        ...campo(
          'VALOR LÍQUIDO DA NFS-e + IBS/CBS',
          moeda(Object.keys(dpsIbs).length ? totalIbsCbs.vTotNF : valores.vLiq),
        ),
        destaque: true,
      },
    ],
  ]);

  const imovel = grupo(dpsIbs.imovel);
  const complementos = [
    nota('NFS-e Subst.', grupo(dps.subst).chSubstda),
    nota('Doc. Ref.', info.docRef),
    ...detalhesImovel('Inf. Obra', grupo(serv.obra)),
    ...detalhesImovel('Inf. Imóvel', imovel),
    ...lista(imovel.gUnidImob).flatMap((unidade) =>
      detalhesImovel('Inf. Imóvel', grupo(unidade)),
    ),
    nota('Cod. Evt.', grupo(serv.atvEvento).idAtvEvt),
    nota('Doc. Tec.', info.idDocTec),
    nota('Núm. Ped.', info.xPed),
    nota(
      'Item Ped.',
      lista(grupo(info.gItemPed).xItemPed)
        .map(texto)
        .filter(Boolean)
        .join(', '),
    ),
    nota('Inf. A. T. Mun.', inf.xOutInf),
    tributosAproximados(grupo(trib.totTrib)),
  ].filter(Boolean);

  return {
    chave,
    numero: texto(inf.nNFSe),
    geradaEm: texto(inf.dhProc),
    municipio: codigoNac.startsWith('99')
      ? ''
      : localidade(
          grupo(emit.enderNac).cMun ?? dps.cLocEmi ?? chave.slice(0, 7),
          opcoes.simulacao ? '' : inf.xLocEmi,
          grupo(emit.enderNac).UF,
        ).replace(' / ', ' - '),
    ambienteGerador: texto(inf.ambGer),
    ambiente: texto(dps.tpAmb),
    identificacao,
    partes,
    servico,
    descricaoServico: texto(codServico.xDescServ),
    totais,
    informacaoContribuinte: nota('Inf. Cont.', info.xInfComp),
    complementos,
  };
}
