type Campo = string | number | boolean | null;
type Campos = Record<string, Campo>;

const CAMPOS_EVENTO = [
  'clienteId',
  'usuarioRepresentadoId',
  'competencia',
  'origem',
  'motivo',
  'requestId',
  'documentoId',
  'tipoDocumento',
  'modelo',
  'chaveAcesso',
  'protocolo',
  'totalDocumentos',
  'cfopAnterior',
  'cfopNovo',
  'arquivoNome',
  'possuiComprovante',
  'dataPagamentoInformada',
  'status',
  'tipo',
  'natureza',
  'valor',
  'numero',
  'baixaId',
  'valorAnterior',
  'valorAtual',
  'statusAnterior',
  'statusApos',
  'role',
  'novaRole',
  'razaoSocial',
  'regimeCompetencia',
  'suspenso',
  'apuraIcms',
  'optanteSimplesNacional',
  'simplesNacionalFonte',
  'authUserRemovido',
  'certificadoId',
  'thumbprint',
  'validadeFim',
  'versaoPlano',
  'dataInicio',
  'dataFim',
  'documentosProcessados',
  'itensAtualizados',
  'itensParaRevisao',
  'ctesAtualizados',
  'ctesComFalha',
  'versao',
  'uf',
  'anoVigencia',
  'ativoAnterior',
  'ativoAtual',
  'manifestacaoAutomatica',
  'reimportacaoForcada',
  'escrituracaoStatus',
  'dataDesligamento',
  'total',
  'importados',
  'ja_existentes',
  'falhas',
] as const;

const CAMPOS_REGRA = [
  'nomeRegra',
  'prioridade',
  'tipoOperacaoOrigem',
  'cfopOrigem',
  'ncm',
  'cstIcmsOrigem',
  'csosnOrigem',
  'ufOrigem',
  'destinacaoMercadoria',
  'cfopDestino',
  'cstIcmsDestino',
  'csosnDestino',
  'apropriaCreditoIcms',
  'percentualReducaoBcIcms',
  'apropriaCreditoIpi',
  'apropriaCreditoPisCofins',
  'cstPisDestino',
  'cstCofinsDestino',
  'exigeCiap',
  'exigeDifalEntrada',
  'observacaoFiscal',
  'ativo',
] as const;

function selecionarCampos(valor: unknown, chaves: readonly string[]): Campos {
  if (typeof valor !== 'object' || valor === null || Array.isArray(valor))
    return {};
  const registro = valor as Record<string, unknown>;
  const campos: Campos = {};

  for (const chave of chaves) {
    const campo = registro[chave];
    if (typeof campo === 'string') campos[chave] = campo.slice(0, 1000);
    else if (
      typeof campo === 'number' ||
      typeof campo === 'boolean' ||
      campo === null
    ) {
      campos[chave] = campo;
    }
  }
  return campos;
}

export function detalhesAuditoria(valor: unknown) {
  const dados =
    typeof valor === 'object' && valor !== null && !Array.isArray(valor)
      ? (valor as Record<string, unknown>)
      : {};
  const certificados = Array.isArray(dados.certificadosAnteriores)
    ? dados.certificadosAnteriores
        .slice(0, 50)
        .map((certificado: unknown) =>
          selecionarCampos(certificado, ['id', 'thumbprint']),
        )
        .filter((certificado) => Object.keys(certificado).length > 0)
    : [];

  return {
    campos: selecionarCampos(dados, CAMPOS_EVENTO),
    antes: selecionarCampos(dados.antes, CAMPOS_REGRA),
    depois: selecionarCampos(dados.depois, CAMPOS_REGRA),
    documentosPorTipo: selecionarCampos(dados.porTipo, [
      'NFE',
      'NFCE',
      'CTE',
      'NFSE',
    ]),
    certificadosAnteriores: certificados,
  };
}
