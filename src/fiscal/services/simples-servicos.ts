import {
  NfseTabelasService,
  type ItemListaServico,
  type ItemNbs,
} from '../../nfse/nfse-tabelas.service';

export type RegraServico = 'ANEXO_III' | 'ANEXO_IV' | 'FATOR_R';
interface DadosServico {
  codigoTributacaoNacional?: string | null;
  codigoNbs?: string | null;
  itemListaServico: string | null;
  cnae: string | null;
}

// Res. CGSN 140/2018, art. 25, § 1º, III a V. A correlação do
// Anexo VIII é indicativa. Não é uma tabela de enquadramento no Simples.
const tabelas = new NfseTabelasService();
const terceiro = new Set(
  '0508 0601 0602 0606 0801 0901 0902 1101 1104 1304 1401 1403 1404 1406 1407 1408 1409 1410 1411 1412 1413 1601 1602 1719'.split(
    ' ',
  ),
);
const quarto = new Set('0704 0710 0713 1102 1714'.split(' '));
const fator = new Set(
  (
    '0101 0102 0104 0105 0106 0107 0108 0201 ' +
    '0401 0402 0403 0404 0405 0406 0408 0409 0410 0411 0412 0413 0414 0415 0416 0418 0419 0420 0421 ' +
    '0501 0502 0503 0504 0507 0604 0703 0719 0720 1002 1003 1004 1006 1007 1008 1009 ' +
    '1701 1703 1704 1706 1709 1712 1715 1716 1717 1718 1720 1721 1723 2301 2801 3001 3201 3301 3501'
  ).split(' '),
);

// O catálogo pode correlacionar a NBS ao subitem amplo, embora a
// atividade do desdobramento nacional seja incompatível com ela.
function conflitoAtividade(nacional: string, nbs: string) {
  if (!nacional || !nbs) return false;
  if (['170201', '170202', '170203'].includes(nacional))
    return nbs === '114110000';
  if (['170204', '170205'].includes(nacional)) return nbs.startsWith('11806');
  if (nacional === '100502') return nbs !== '109051200';
  if (nacional.startsWith('1001'))
    return (nacional === '100102') !== ['109061100', '109061200'].includes(nbs);
  return false;
}

function regraAtividade(
  item: string,
  nacional: string,
  nbs: string,
  cnae: string,
): RegraServico | null {
  if (conflitoAtividade(nacional, nbs)) return null;
  // Um único subitem municipal pode reunir atividades de anexos distintos.
  if (item === '1702') {
    const traducao = nbs === '114110000';
    const apoio = nbs.startsWith('11806');
    if (['170201', '170202', '170203'].includes(nacional)) return 'ANEXO_III';
    if (['170204', '170205'].includes(nacional)) return 'FATOR_R';
    if (traducao) return 'FATOR_R';
    if (apoio) return 'ANEXO_III';
  }
  if (item === '1005') {
    if (['110012100', '110012200'].includes(nbs)) return 'ANEXO_III';
    return nbs ? 'FATOR_R' : null;
  }
  if (nacional === '100102') return 'ANEXO_III';
  if (item === '1001') return nacional ? 'FATOR_R' : null;
  if (nacional === '041703') return 'ANEXO_III';
  if (nacional === '070106' || nacional === '071101') return 'ANEXO_IV';
  if (item === '0701')
    return nacional || /^(711|712)/.test(cnae) ? 'FATOR_R' : null;
  if (item === '0702' || item === '0705') {
    // Instalações isoladas e reformas contratadas como obra exigem distinção.
    if (nbs) return /^1010[12]/.test(nbs) ? 'ANEXO_IV' : null;
    return /^(41|42)/.test(cnae) ? 'ANEXO_IV' : null;
  }
  if (item === '1102' && nbs === '118022000') return null;
  if (item === '0802') {
    if (nbs === '122051300') return 'ANEXO_III';
    if (cnae === '8591100' || cnae === '9313100') return 'FATOR_R';
    if (nbs === '122052000') return null;
    if (nbs || /^859(3|9)/.test(cnae)) return 'ANEXO_III';
  }
  if (terceiro.has(item)) return 'ANEXO_III';
  if (quarto.has(item)) return 'ANEXO_IV';
  if (fator.has(item)) return 'FATOR_R';
  // CNAE só como recurso para documentos legados sem item LC 116.
  if (!item && !nbs) {
    if (
      /^(6201501|6202300|6203100|6204000|7111100|8591100|9313100|86305\d\d|86500\d\d)$/.test(
        cnae,
      )
    )
      return 'FATOR_R';
    if (/^(6920601|4520001|8593700|8599604|8599699)$/.test(cnae))
      return 'ANEXO_III';
    if (/^(6911701|4120400|8121400|8122200)$/.test(cnae)) return 'ANEXO_IV';
  }
  return null;
}

function codigo(valor?: string | null) {
  return (valor ?? '').trim().replace(/[.\s/-]/g, '');
}

const ATIVIDADE_AMBIGUA =
  'Os códigos não distinguem a atividade com segurança. Confira o serviço contratado.';

export function servicoMemorizavel(
  dados: ReturnType<typeof classificarServicoSimples>,
) {
  // Uma revisão pode esclarecer uma atividade ambígua, mas não corrige
  // documentos com códigos inválidos ou contraditórios.
  return (
    tabelas.possuiItemLc116(dados.item) &&
    (!dados.alerta ||
      (dados.alerta === ATIVIDADE_AMBIGUA &&
        !conflitoAtividade(dados.nacional, dados.nbs)))
  );
}

export function classificarServicoSimples(dados: DadosServico) {
  const informado = codigo(dados.itemListaServico);
  const nacional =
    codigo(dados.codigoTributacaoNacional) ||
    (informado.length === 6 ? informado : '');
  const nbs = codigo(dados.codigoNbs);
  const cnae = codigo(dados.cnae);
  const lc =
    informado.length === 6
      ? informado.slice(0, 4)
      : informado
        ? informado.padStart(4, '0')
        : '';
  const servico = tabelas.obter<ItemListaServico>(
    'lista-servicos-nacional',
    nacional,
  );
  const item = servico?.item.replace('.', '') ?? lc;
  const detalheNbs = tabelas.obter<ItemNbs>('nbs', nbs);
  const sugestao = regraAtividade(item, nacional, nbs, cnae);
  let alerta: string | null = null;
  if (nacional && !servico)
    alerta = 'Código de tributação nacional fora do catálogo.';
  else if (
    servico &&
    lc &&
    (lc !== item || (informado.length === 6 && informado !== nacional))
  )
    alerta = 'O item da LC 116 diverge do código nacional.';
  else if (nbs && !detalheNbs) alerta = 'NBS fora do catálogo.';
  else if (nbs && !tabelas.correlacionaNbs(item, nacional, nbs))
    alerta =
      'A correlação oficial não confirma esta NBS para o serviço. Confira a atividade efetiva.';
  else if (!sugestao) alerta = ATIVIDADE_AMBIGUA;
  const origem = nacional
    ? nbs
      ? 'Código nacional e NBS'
      : 'Código nacional'
    : item
      ? nbs
        ? 'LC 116 e NBS'
        : 'LC 116'
      : 'CNAE';
  return {
    nacional,
    nbs,
    item,
    cnae,
    origem,
    alerta,
    descricao:
      servico?.descricao ??
      (item ? 'Serviço municipal' : 'Serviço sem item da LC 116'),
    descricaoNbs: detalheNbs?.descricao ?? null,
    // A sugestão serve apenas à prévia. Pendências impedem o fechamento.
    regra: sugestao ?? 'ANEXO_III',
  };
}
