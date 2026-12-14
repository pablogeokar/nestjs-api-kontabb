/**
 * PDF text extraction and fiscal data parsing.
 * Mirrors the web project logic for extracting Brazilian tax document data.
 */

export type TipoDocumento =
  | 'DAS'
  | 'DAS-COMPL'
  | 'DAS-PARCSN'
  | 'DAS-PGFN'
  | 'PGFN-SISPAR'
  | 'FGTS'
  | 'DARF'
  | 'INSS'
  | 'DAE'
  | 'DESCONHECIDO';

export interface DadosFiscais {
  cnpj: string | null;
  cpf: string | null;
  periodo: string | null;
  vencimento: string | null;
  tipo: TipoDocumento;
  valor: string | null;
  parcelamento?: {
    parcela?: number;
    totalParcelas?: number;
    numeroParcelamento?: string;
    codigoPgfn?: string;
  } | null;
}

function formatCnpj(digits: string): string {
  return digits.replace(
    /(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})/,
    '$1.$2.$3/$4-$5',
  );
}

function extractCnpj(text: string): string | null {
  const contextMatch = text.match(
    /(?:CPF\/CNPJ[^\d]{0,25}|CNPJ[^\d]{0,15})(\d{2}[.\s]?\d{3}[.\s]?\d{3}(?:[/\s]?\d{4}[-\s]?\d{2})?)/i,
  );
  if (contextMatch) {
    const raw = contextMatch[1].replace(/[^\d]/g, '');
    if (raw.length === 14) return formatCnpj(raw);
    if (raw.length === 8) return contextMatch[1].trim();
  }
  const fullMatch = text.match(/\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}/);
  if (fullMatch) return fullMatch[0];
  return null;
}

function extractCpf(text: string): string | null {
  const contextMatch = text.match(
    /(?:CPF[^\d/]{0,15})(\d{3}[.\s]?\d{3}[.\s]?\d{3}[-\s]?\d{2})/i,
  );
  if (contextMatch) {
    const raw = contextMatch[1].replace(/[^\d]/g, '');
    if (raw.length === 11) {
      return raw.replace(/(\d{3})(\d{3})(\d{3})(\d{2})/, '$1.$2.$3-$4');
    }
  }

  return text.match(/\d{3}\.\d{3}\.\d{3}-\d{2}/)?.[0] ?? null;
}

const MES_MAP: Record<string, string> = {
  janeiro: '01',
  fevereiro: '02',
  marco: '03',
  abril: '04',
  maio: '05',
  junho: '06',
  julho: '07',
  agosto: '08',
  setembro: '09',
  outubro: '10',
  novembro: '11',
  dezembro: '12',
};

function normalizeMes(mes: string): string {
  return mes
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

/**
 * Guia de INSS/DARF do 13º salário: o "Período de Apuração" traz apenas o ano
 * ("2026") e a observação/composição indica "13º salário". A competência do 13º
 * é `13/AAAA`, o que também evita colisão com a guia mensal de dezembro.
 */
function extractCompetencia13(text: string): string | null {
  if (!/Receitas\s+Federais/i.test(text)) return null;
  if (!/\b13\s*[ºo°]?\s*sal[aá]rio/i.test(text)) return null;
  const ano =
    text.match(/\bPA:\s*(20\d{2})\b/i)?.[1] ??
    text.match(/Raz[aã]o\s+Social\s+(20\d{2})\s+\d{2}\/\d{2}\/20\d{2}/i)?.[1] ??
    text.match(/Per[ií]odo\s+de\s+Apura[cç][aã]o\s+(20\d{2})\b/i)?.[1];
  return ano ? `13/${ano}` : null;
}

function extractPeriodo(text: string): string | null {
  const competencia13 = extractCompetencia13(text);
  if (competencia13) return competencia13;
  // FGTS Digital (GFD): the competency (MM/YYYY) appears in the "Composição do
  // Documento" block, glued to the value columns right before "N Total Geral".
  // It must be read before the generic rules, otherwise the due date (dd/mm/yyyy)
  // is picked up by mistake.
  const fgtsCompetencia = text.match(
    /(\d{2})\/(20\d{2})\s+\d+\s+Total\s+Geral/i,
  );
  if (fgtsCompetencia) {
    return `${fgtsCompetencia[1]}/${fgtsCompetencia[2]}`;
  }
  const extenso = text.match(
    /\b(janeiro|fevereiro|mar[cç]o|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)\/(20\d{2})\b/i,
  );
  if (extenso) {
    const num = MES_MAP[normalizeMes(extenso[1])];
    return num ? `${num}/${extenso[2]}` : null;
  }
  if (/\bDiversos\b/i.test(text) && /Parcel|PARCSN/i.test(text)) {
    const venc = text.match(
      /(?:Pagar\s+(?:este\s+documento\s+)?at[eé]|Vencimento)[^\d]*(\d{2})\/(\d{2})\/(20\d{2})/i,
    );
    if (venc) return `${venc[2]}/${venc[3]}`;
  }
  const contextual = text.match(
    /(?:Per[ií]odo de Apura[cç][aã]o|Compet[eê]ncia|Refer[eê]ncia)[^\d]*(0[1-9]|1[0-2])\/(20\d{2})/i,
  );
  if (contextual) return `${contextual[1]}/${contextual[2]}`;
  const generic = text.match(/\b(0[1-9]|1[0-2])\/(20\d{2})\b/);
  if (generic) return generic[0];
  return null;
}

function extractVencimento(text: string): string | null {
  const contextual = text.match(
    /(?:Pagar\s+(?:este\s+documento\s+)?at[eé]|Data\s+de\s+Vencimento)[^\d]*(\d{2}\/\d{2}\/20\d{2})/i,
  );
  if (contextual) return contextual[1];
  const matches = [...text.matchAll(/\b(\d{2})\/(\d{2})\/(20\d{2})\b/g)];
  return matches.length > 0 ? matches[0][0] : null;
}

function detectTipo(text: string): TipoDocumento {
  if (/Simples Nacional/i.test(text)) {
    if (/PGFN[-\s]?SISPAR|REC\.?\s*DIVIDA\s*ATIVA/i.test(text))
      return 'DAS-PGFN';
    if (/DAS\s+de\s+PARCSN|N[uú]mero\s+do\s+Parcelamento/i.test(text))
      return 'DAS-PARCSN';
    if (/DAS\s+complementar/i.test(text)) return 'DAS-COMPL';
    return 'DAS';
  }
  if (/PGFN[-\s]?SISPAR/i.test(text)) return 'PGFN-SISPAR';
  if (/FGTS Digital|GFD|Guia do FGTS/i.test(text)) return 'FGTS';
  if (/Receitas Federais/i.test(text)) {
    if (/CP SEGURADOS|CONTR PREV|10[89][0-9]/i.test(text)) return 'INSS';
    return 'DARF';
  }
  if (
    /DAE|documento\s+de\s+arrecada[cç][aã]o\s+estadual|ANTECIPA[CÇC][AÃA]O\s+PARCIAL/i.test(
      text,
    )
  )
    return 'DAE';
  return 'DESCONHECIDO';
}

function extractValor(text: string): string | null {
  const match = text.match(
    /(?:Valor[^\d\n]{0,40}|Total da Guia:[^\d\n]{0,10}|Total\s+a\s+Recolher\s+R\$\s*)([\d]{1,3}(?:\.\d{3})*,\d{2})/i,
  );
  return match ? match[1] : null;
}

function extractParcelamento(
  text: string,
  tipo: TipoDocumento,
): DadosFiscais['parcelamento'] {
  // FGTS Digital parcelamento: identified by the "PARCELAMENTO:<numero>:<p>/<t>"
  // tag printed on the guia (e.g. "Tag PARCELAMENTO:2026049459:1/10").
  if (tipo === 'FGTS') {
    const fgtsTag = text.match(/PARCELAMENTO:\s*(\d+)\s*:\s*(\d+)\/(\d+)/i);
    if (!fgtsTag) return null;
    return {
      numeroParcelamento: fgtsTag[1],
      parcela: parseInt(fgtsTag[2], 10),
      totalParcelas: parseInt(fgtsTag[3], 10),
    };
  }
  if (tipo !== 'DAS-PARCSN' && tipo !== 'DAS-PGFN' && tipo !== 'PGFN-SISPAR') {
    return null;
  }
  const result: NonNullable<DadosFiscais['parcelamento']> = {};
  const parcelaMatch = text.match(/Parcela:\s*(\d+)\/(\d+)/i);
  if (parcelaMatch) {
    result.parcela = parseInt(parcelaMatch[1], 10);
    result.totalParcelas = parseInt(parcelaMatch[2], 10);
  }
  const numMatch = text.match(/N[uú]mero\s+do\s+Parcelamento:\s*(\d+)/i);
  if (numMatch) result.numeroParcelamento = numMatch[1];
  const pgfnMatch = text.match(/PGFN[-\s]?SISPAR[:\s]*(\d+)/i);
  if (pgfnMatch) result.codigoPgfn = pgfnMatch[1];
  return Object.keys(result).length > 0 ? result : null;
}

export function extractDadosFiscais(text: string): DadosFiscais {
  const tipo = detectTipo(text);
  return {
    cnpj: extractCnpj(text),
    cpf: extractCpf(text),
    periodo: extractPeriodo(text),
    vencimento: extractVencimento(text),
    tipo,
    valor: extractValor(text),
    parcelamento: extractParcelamento(text, tipo),
  };
}

export async function extractPdfText(buffer: Buffer): Promise<string> {
  const { extractText } = await import('unpdf');
  const uint8 = new Uint8Array(
    buffer.buffer,
    buffer.byteOffset,
    buffer.byteLength,
  );
  const result = await extractText(uint8, { mergePages: true });
  return result.text ?? '';
}
