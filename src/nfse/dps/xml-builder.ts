/** Construção de XML sem template de string: escapa texto e atributos. */

export type No = {
  nome: string;
  atributos?: Record<string, string>;
  filhos?: (No | null | undefined | false)[];
  texto?: string;
};

// Caracteres não permitidos em XML 1.0.
// eslint-disable-next-line no-control-regex
const INVALIDOS = /[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD]/g;

export function escaparXml(valor: string): string {
  return valor
    .replace(INVALIDOS, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function el(
  nome: string,
  conteudo?: string | (No | null | undefined | false)[],
  atributos?: Record<string, string>,
): No {
  return typeof conteudo === 'string'
    ? { nome, texto: conteudo, atributos }
    : { nome, filhos: conteudo ?? [], atributos };
}

/** Elemento opcional: omitido quando o valor é nulo ou vazio. */
export function opt(nome: string, valor: string | null | undefined): No | null {
  return valor === null || valor === undefined || valor === ''
    ? null
    : el(nome, valor);
}

export function serializar(no: No): string {
  const attrs = Object.entries(no.atributos ?? {})
    .map(([k, v]) => ` ${k}="${escaparXml(v)}"`)
    .join('');
  if (no.texto !== undefined) {
    return `<${no.nome}${attrs}>${escaparXml(no.texto)}</${no.nome}>`;
  }
  const filhos = (no.filhos ?? []).filter((f): f is No => Boolean(f));
  return `<${no.nome}${attrs}>${filhos.map(serializar).join('')}</${no.nome}>`;
}
