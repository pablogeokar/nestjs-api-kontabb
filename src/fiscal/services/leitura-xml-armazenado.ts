import {
  parseManualFiscalXml,
  type ParsedDocumentoFiscal,
} from './dfe-document.parser';

/**
 * Resultado da leitura do XML armazenado de um documento já persistido.
 * Cada estado tem tratamento próprio no reprocessamento:
 * - LIDO: o conteúdo pertence ao documento e pode alimentar a classificação.
 * - XML_INDISPONIVEL: falha de storage (ausência, acesso, timeout). Não é
 *   evidência contra o documento; a conferência anterior é preservada.
 * - XML_MALFORMADO: o conteúdo foi lido, mas não é um documento fiscal válido.
 * - IDENTIDADE_DIVERGENTE: o XML é válido, mas pertence a outra chave/modelo.
 */
export type LeituraXmlArmazenado =
  | { estado: 'LIDO'; parsed: ParsedDocumentoFiscal }
  | { estado: 'XML_INDISPONIVEL' }
  | { estado: 'XML_MALFORMADO' }
  | {
      estado: 'IDENTIDADE_DIVERGENTE';
      divergencias: Array<{ campo: 'chaveAcesso' | 'modelo' }>;
    };

export interface IdentidadeDocumentoPersistido {
  chaveAcesso: string;
  modelo: string;
}

export function verificarIdentidadeXml(
  documento: IdentidadeDocumentoPersistido,
  parsed: Pick<ParsedDocumentoFiscal, 'chaveAcesso' | 'modelo'>,
): Array<{ campo: 'chaveAcesso' | 'modelo' }> {
  const divergencias: Array<{ campo: 'chaveAcesso' | 'modelo' }> = [];
  // NFS-e e outros modelos municipais não têm chave/modelo SEFAZ comparáveis.
  const modelosComChave = ['55', '57', '65'];
  if (
    !modelosComChave.includes(documento.modelo) &&
    !modelosComChave.includes(parsed.modelo)
  )
    return divergencias;
  if (parsed.chaveAcesso !== documento.chaveAcesso)
    divergencias.push({ campo: 'chaveAcesso' });
  if (parsed.modelo !== documento.modelo)
    divergencias.push({ campo: 'modelo' });
  return divergencias;
}

export async function lerXmlArmazenado(
  documento: IdentidadeDocumentoPersistido & { xmlKey: string },
  download: (key: string) => Promise<Buffer>,
): Promise<LeituraXmlArmazenado> {
  let conteudo: string;
  try {
    conteudo = (await download(documento.xmlKey)).toString('utf8');
  } catch {
    return { estado: 'XML_INDISPONIVEL' };
  }
  let resultado: ReturnType<typeof parseManualFiscalXml>;
  try {
    resultado = parseManualFiscalXml(conteudo);
  } catch {
    return { estado: 'XML_MALFORMADO' };
  }
  if (resultado.status !== 'DOCUMENTO') return { estado: 'XML_MALFORMADO' };
  const divergencias = verificarIdentidadeXml(documento, resultado.documento);
  if (divergencias.length)
    return { estado: 'IDENTIDADE_DIVERGENTE', divergencias };
  return { estado: 'LIDO', parsed: resultado.documento };
}

/**
 * Campos de integridade a gravar quando o XML não pôde ser usado. Retorna
 * `null` quando nada deve mudar: uma falha temporária não regride uma
 * conferência anterior, e um documento nunca conferido já está não conferido.
 */
export function integridadeParaLeituraFalha(
  leitura: Exclude<LeituraXmlArmazenado, { estado: 'LIDO' }>,
) {
  if (leitura.estado !== 'IDENTIDADE_DIVERGENTE') return null;
  return {
    integridadeConferida: true,
    integridadeStatus: 'DIVERGENTE' as const,
    integridadeDetalhes: {
      status: 'DIVERGENTE',
      verificacoes: [],
      divergencias: leitura.divergencias.map(({ campo }) => ({
        codigo: 'IDENTIDADE_XML_DIVERGENTE',
        campo,
      })),
    },
  };
}
