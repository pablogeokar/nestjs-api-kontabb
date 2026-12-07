/** Validação e utilitários puros de documentos usados na NFS-e. */

export function isValidCpf(value: string): boolean {
  const cpf = value.replace(/\D/g, '');
  if (!/^\d{11}$/.test(cpf) || /^(\d)\1{10}$/.test(cpf)) return false;
  const digito = (base: string, peso: number) => {
    let soma = 0;
    for (const caractere of base) soma += Number(caractere) * peso--;
    const resto = (soma * 10) % 11;
    return resto === 10 ? 0 : resto;
  };
  return (
    digito(cpf.slice(0, 9), 10) === Number(cpf[9]) &&
    digito(cpf.slice(0, 10), 11) === Number(cpf[10])
  );
}

/** CNPJ numérico (XSD 1.01 não aceita letras) com dígitos verificadores. */
export function isValidCnpjNumerico(value: string): boolean {
  const cnpj = value.replace(/\D/g, '');
  if (!/^\d{14}$/.test(cnpj) || /^(\d)\1{13}$/.test(cnpj)) return false;
  const digito = (base: string, pesos: number[]) => {
    const soma = base
      .split('')
      .reduce((total, c, i) => total + Number(c) * pesos[i], 0);
    const resto = soma % 11;
    return resto < 2 ? 0 : 11 - resto;
  };
  const d1 = digito(cnpj.slice(0, 12), [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  const d2 = digito(
    cnpj.slice(0, 12) + d1,
    [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2],
  );
  return d1 === Number(cnpj[12]) && d2 === Number(cnpj[13]);
}

/**
 * Id da DPS no pacote 1.01: "DPS" + município (7) + tipo de inscrição (1,
 * 2 = CNPJ) + inscrição (14) + série (5) + número (15). Retorna null se o
 * CNPJ não for numérico, caso ainda sem suporte.
 */
export function montarDpsId(params: {
  municipioIbge: string;
  cnpj: string;
  serie: string;
  numero: number;
}): string | null {
  if (!/^\d{7}$/.test(params.municipioIbge)) return null;
  if (!/^\d{14}$/.test(params.cnpj)) return null;
  if (!/^\d{1,5}$/.test(params.serie)) return null;
  if (!Number.isSafeInteger(params.numero) || params.numero < 1) return null;
  return (
    `DPS${params.municipioIbge}2${params.cnpj}` +
    `${params.serie.padStart(5, '0')}${String(params.numero).padStart(15, '0')}`
  );
}

/** Soma decimal exata em centavos para valores "123.45". */
export function valorParaCentavos(valor: string): bigint {
  const [inteiro, fracao = ''] = valor.split('.');
  return BigInt(inteiro) * 100n + BigInt(fracao.padEnd(2, '0'));
}
