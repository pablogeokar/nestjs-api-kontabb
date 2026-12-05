import type { MotivoItemFiscal } from './motivos-item-fiscal';

/**
 * Motivos de XML no nível do documento. Usam os mesmos códigos estáveis do
 * contrato de itens (`XML_INDISPONIVEL`, `XML_DIVERGENTE`), derivados do estado
 * persistido: integridade conferida e última tentativa de leitura do XML.
 */
export type MotivoXmlDocumento = Extract<
  MotivoItemFiscal,
  'XML_INDISPONIVEL' | 'XML_DIVERGENTE'
>;

export interface MotivoXmlDocumentoDetalhado {
  codigo: MotivoXmlDocumento;
  /** Descrições curtas e sem dados sensíveis (campos e contagens). */
  detalhes: string[];
  /**
   * Em `XML_INDISPONIVEL`: verdadeiro quando a integridade anterior é `OK`,
   * ou seja, a falha é de leitura e a conferência vigente não foi perdida.
   */
  conferencia_anterior_preservada: boolean;
}

export interface EntradaMotivosXml {
  modelo: string;
  integridadeStatus: string | null | undefined;
  integridadeDetalhes: Record<string, unknown> | null | undefined;
  xmlLeituraStatus: string | null | undefined;
}

const CAMPOS_LEGIVEIS: Record<string, string> = {
  chaveAcesso: 'a chave de acesso do XML não é a do documento',
  modelo: 'o modelo do XML não é o do documento',
};

function detalhesDeDivergencia(
  detalhes: Record<string, unknown> | null | undefined,
): string[] {
  const divergencias = Array.isArray(detalhes?.divergencias)
    ? (detalhes.divergencias as Array<Record<string, unknown>>)
    : [];
  const saida: string[] = [];
  for (const d of divergencias) {
    const codigo = typeof d?.codigo === 'string' ? d.codigo : null;
    if (codigo === 'IDENTIDADE_XML_DIVERGENTE') {
      const campo = typeof d.campo === 'string' ? d.campo : '';
      saida.push(
        `Identidade: ${CAMPOS_LEGIVEIS[campo] ?? 'o XML pertence a outro documento'}.`,
      );
    } else if (codigo === 'ITENS_PERSISTIDOS_DIVERGENTES') {
      saida.push(
        `Itens: o XML declara ${String(d.declarado)} e a escrituração tem ${String(d.persistido)}.`,
      );
    } else if (typeof d?.mensagem === 'string') {
      saida.push(d.mensagem.slice(0, 200));
    } else if (typeof d?.campo === 'string') {
      saida.push(`Divergência em ${d.campo}.`);
    }
  }
  return saida;
}

export function motivosXmlDoDocumento(
  entrada: EntradaMotivosXml,
): MotivoXmlDocumentoDetalhado[] {
  // NFS-e não tem XML fiscal SEFAZ conferido por esta política.
  if (entrada.modelo === 'NFSE') return [];
  const motivos: MotivoXmlDocumentoDetalhado[] = [];
  const divergente =
    entrada.integridadeStatus === 'DIVERGENTE' ||
    entrada.xmlLeituraStatus === 'IDENTIDADE_DIVERGENTE';
  if (divergente) {
    const detalhes = detalhesDeDivergencia(entrada.integridadeDetalhes);
    motivos.push({
      codigo: 'XML_DIVERGENTE',
      detalhes: detalhes.length
        ? detalhes
        : ['O XML diverge do documento registrado.'],
      conferencia_anterior_preservada: false,
    });
  }
  const falhaDeLeitura =
    entrada.xmlLeituraStatus === 'XML_INDISPONIVEL' ||
    entrada.xmlLeituraStatus === 'XML_MALFORMADO';
  const nuncaConferido =
    entrada.integridadeStatus === 'NAO_CONFERIDA' &&
    entrada.xmlLeituraStatus !== 'LIDO' &&
    !divergente;
  if (falhaDeLeitura || nuncaConferido) {
    motivos.push({
      codigo: 'XML_INDISPONIVEL',
      detalhes: [
        entrada.xmlLeituraStatus === 'XML_MALFORMADO'
          ? 'O arquivo foi lido, mas não é um documento fiscal válido.'
          : falhaDeLeitura
            ? 'O arquivo não pôde ser lido na última tentativa.'
            : 'O documento ainda não teve o XML conferido.',
      ],
      conferencia_anterior_preservada:
        falhaDeLeitura && entrada.integridadeStatus === 'OK',
    });
  }
  return motivos;
}
