import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

/**
 * Tabelas oficiais de domínio da NFS-e, versionadas em arquivos JSON
 * (`src/assets/nfse/tabelas`). Não ocupam o banco e mudam só por revisão de
 * código, com fonte e hash registrados em cada arquivo.
 */
export const TABELAS_NFSE = [
  'lista-servicos-nacional',
  'nbs',
  'cindop',
  'cclasstrib',
  'cst-ibscbs',
] as const;
export type TabelaNfse = (typeof TABELAS_NFSE)[number];

interface ArquivoTabela<T> {
  tabela: string;
  fonte: string;
  versao: string;
  obtidoEm: string;
  sha256: string | null;
  itens: T[];
}

export interface ItemListaServico {
  codigo: string;
  item: string;
  descricao: string;
  grupo: string;
  subitem: string;
}
export interface ItemNbs {
  codigo: string;
  formatado: string;
  descricao: string;
  grupo: string;
}
export interface ItemCIndOp {
  codigo: string;
  tipoOperacao: string;
  caracteristica: string;
  local: string;
  dispositivo: string;
  localIncidencia: string;
}
export interface ItemCClassTrib {
  codigo: string;
  cst: string;
  descricao: string;
  tratamento: string;
  tipoAliquota: string | null;
  reducaoCbs: number | null;
  reducaoIbsUf: number | null;
  reducaoIbsMun: number | null;
  atualizadoEm: string | null;
}
export interface ItemCst {
  codigo: string;
  descricao: string;
}
interface ItemCorrelacao {
  item: string;
  nbs: string[];
  cIndOp: string[];
  cClassTrib: string[];
}

type Item = ItemListaServico | ItemNbs | ItemCIndOp | ItemCClassTrib | ItemCst;

const DIRETORIO = join(__dirname, '..', 'assets', 'nfse', 'tabelas');
const LIMITE = 30;

/** Minúsculas sem acento, para busca tolerante. */
function normalizar(texto: string): string {
  return texto
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function textoBusca(tabela: TabelaNfse, item: Item): string {
  const i = item as unknown as Record<string, unknown>;
  const partes = [i.codigo, i.descricao, i.grupo, i.subitem, i.item];
  if (tabela === 'nbs') partes.push(i.formatado);
  if (tabela === 'cindop') {
    partes.push(i.tipoOperacao, i.caracteristica, i.localIncidencia);
  }
  if (tabela === 'cclasstrib') partes.push(i.tratamento, i.cst);
  return normalizar(partes.filter(Boolean).join(' '));
}

export interface ErroCampo {
  campo: string;
  mensagem: string;
}

@Injectable()
export class NfseTabelasService {
  private readonly cache = new Map<string, ArquivoTabela<unknown>>();
  private readonly indices = new Map<string, Map<string, Item>>();
  private readonly textos = new Map<string, string[]>();

  private arquivo<T>(nome: string): ArquivoTabela<T> {
    let a = this.cache.get(nome);
    if (!a) {
      a = JSON.parse(
        readFileSync(join(DIRETORIO, `${nome}.json`), 'utf8'),
      ) as ArquivoTabela<unknown>;
      this.cache.set(nome, a);
    }
    return a as ArquivoTabela<T>;
  }

  private indice(tabela: TabelaNfse): Map<string, Item> {
    let idx = this.indices.get(tabela);
    if (!idx) {
      const itens = this.arquivo<Item>(tabela).itens;
      idx = new Map(itens.map((i) => [i.codigo, i]));
      this.indices.set(tabela, idx);
      this.textos.set(
        tabela,
        itens.map((i) => textoBusca(tabela, i)),
      );
    }
    return idx;
  }

  obter<T extends Item>(tabela: TabelaNfse, codigo: string): T | null {
    return (this.indice(tabela).get(codigo) as T | undefined) ?? null;
  }

  /** Metadados de origem, exibidos na interface ao lado dos campos. */
  fontes() {
    return TABELAS_NFSE.map((t) => {
      const a = this.arquivo(t);
      return {
        tabela: t,
        versao: a.versao,
        fonte: a.fonte,
        obtidoEm: a.obtidoEm,
        total: a.itens.length,
      };
    });
  }

  /**
   * Busca por código (prefixo, ignorando pontuação) ou por palavras da
   * descrição, sem acento. Código exato vem primeiro.
   */
  buscar(
    tabela: string,
    termo: string | undefined,
    filtros: { cst?: string; codigos?: string[] } = {},
  ) {
    if (!(TABELAS_NFSE as readonly string[]).includes(tabela)) {
      throw new NotFoundException({
        code: 'NFSE_TABELA_INEXISTENTE',
        message: 'Tabela não encontrada.',
      });
    }
    const t = tabela as TabelaNfse;
    this.indice(t);
    const itens = this.arquivo<Item>(t).itens;
    const textos = this.textos.get(t) ?? [];
    const busca = normalizar((termo ?? '').trim()).slice(0, 100);
    const digitos = busca.replace(/[^0-9]/g, '');
    const palavras = busca
      .replace(/[^a-z0-9 ]/g, ' ')
      .split(/\s+/)
      .filter((p) => p.length >= 2 && !/^\d+$/.test(p));
    const permitidos = filtros.codigos ? new Set(filtros.codigos) : null;
    const resultado: { item: Item; peso: number }[] = [];
    itens.forEach((item, i) => {
      if (permitidos && !permitidos.has(item.codigo)) return;
      if (filtros.cst && (item as ItemCClassTrib).cst !== filtros.cst) return;
      let peso = 0;
      if (!busca) peso = 1;
      else {
        const codigo = item.codigo;
        if (digitos && codigo === digitos) peso = 100;
        else if (digitos.length >= 2 && codigo.startsWith(digitos)) peso = 50;
        if (palavras.length && palavras.every((p) => textos[i].includes(p))) {
          peso += 10;
        }
        if (!peso) return;
      }
      resultado.push({ item, peso });
    });
    resultado.sort(
      (a, b) => b.peso - a.peso || a.item.codigo.localeCompare(b.item.codigo),
    );
    return {
      data: resultado.slice(0, LIMITE).map((r) => r.item),
      total: resultado.length,
    };
  }

  private itensLc116?: Set<string>;

  possuiItemLc116(item: string) {
    this.itensLc116 ??= new Set(
      this.arquivo<ItemListaServico>('lista-servicos-nacional').itens.map(
        (linha) => linha.item.replace('.', ''),
      ),
    );
    return this.itensLc116.has(item);
  }

  /** Confere também serviços municipais que só informam o subitem da LC 116. */
  correlacionaNbs(item: string, nacional: string, nbs: string) {
    const subitem = `${item.slice(0, 2)}.${item.slice(2)}`;
    const completo = nacional ? `${subitem}.${nacional.slice(4)}` : null;
    return this.arquivo<ItemCorrelacao>('correlacao-servico').itens.some(
      (linha) =>
        (linha.item === subitem || linha.item === completo) &&
        linha.nbs.includes(nbs),
    );
  }

  /**
   * Sugestões do Anexo VIII (correlação item LC 116 → NBS, cIndOp e
   * cClassTrib). Material oficial ainda em elaboração: serve de ponto de
   * partida, a contabilidade confirma cada código.
   */
  sugestoes(codigoTributacaoNacional: string) {
    const servico = this.obter<ItemListaServico>(
      'lista-servicos-nacional',
      codigoTributacaoNacional,
    );
    if (!servico) {
      throw new NotFoundException({
        code: 'NFSE_CODIGO_NACIONAL_INEXISTENTE',
        message: 'Código de tributação nacional inexistente.',
      });
    }
    const c = codigoTributacaoNacional;
    const chaveCompleta = `${c.slice(0, 2)}.${c.slice(2, 4)}.${c.slice(4)}`;
    const correlacao = this.arquivo<ItemCorrelacao>(
      'correlacao-servico',
    ).itens.find((e) => e.item === servico.item || e.item === chaveCompleta);
    const validos = <T extends Item>(tabela: TabelaNfse, codigos: string[]) =>
      codigos
        .map((codigo) => this.obter<T>(tabela, codigo))
        .filter((x): x is T => x !== null);
    return {
      servico,
      fonte: this.arquivo('correlacao-servico').versao,
      nbs: validos<ItemNbs>('nbs', correlacao?.nbs ?? []),
      cIndOp: validos<ItemCIndOp>('cindop', correlacao?.cIndOp ?? []),
      cClassTrib: validos<ItemCClassTrib>(
        'cclasstrib',
        correlacao?.cClassTrib ?? [],
      ),
    };
  }

  /**
   * Códigos ligados ao serviço pela correlação oficial, por tabela. `null`
   * significa que a correlação não cobre aquela tabela para o serviço: a
   * escolha fica livre dentro da tabela vigente.
   */
  relacionados(codigoTributacaoNacional: string): {
    nbs: string[] | null;
    cindop: string[] | null;
    cclasstrib: string[] | null;
  } {
    const r = this.sugestoes(codigoTributacaoNacional);
    const ou = (itens: { codigo: string }[]) =>
      itens.length ? itens.map((i) => i.codigo) : null;
    return {
      nbs: ou(r.nbs),
      cindop: ou(r.cIndOp),
      cclasstrib: ou(r.cClassTrib),
    };
  }

  /** Confere os códigos do catálogo contra as tabelas oficiais. */
  validarServico(dto: {
    codigo_tributacao_nacional?: string;
    codigo_nbs?: string | null;
    ibscbs_cst?: string | null;
    ibscbs_class_trib?: string | null;
    ibscbs_ind_op?: string | null;
  }) {
    const erros: ErroCampo[] = [];
    if (
      dto.codigo_tributacao_nacional &&
      !this.obter('lista-servicos-nacional', dto.codigo_tributacao_nacional)
    ) {
      erros.push({
        campo: 'codigo_tributacao_nacional',
        mensagem: 'Código não consta na lista de serviços nacional (Anexo B).',
      });
    }
    if (dto.codigo_nbs && !this.obter('nbs', dto.codigo_nbs)) {
      erros.push({
        campo: 'codigo_nbs',
        mensagem: 'NBS não consta na tabela NBS 2.0 (Anexo B).',
      });
    }
    if (dto.ibscbs_ind_op && !this.obter('cindop', dto.ibscbs_ind_op)) {
      erros.push({
        campo: 'ibscbs_ind_op',
        mensagem: 'cIndOp não consta na tabela da NFS-e (Anexo VII).',
      });
    }
    if (dto.ibscbs_cst && !this.obter('cst-ibscbs', dto.ibscbs_cst)) {
      erros.push({
        campo: 'ibscbs_cst',
        mensagem: 'CST sem classificação tributária aplicável à NFS-e.',
      });
    }
    if (dto.ibscbs_class_trib) {
      const cct = this.obter<ItemCClassTrib>(
        'cclasstrib',
        dto.ibscbs_class_trib,
      );
      if (!cct) {
        erros.push({
          campo: 'ibscbs_class_trib',
          mensagem: 'cClassTrib não aplicável à NFS-e na tabela oficial.',
        });
      } else if (dto.ibscbs_cst && cct.cst !== dto.ibscbs_cst) {
        erros.push({
          campo: 'ibscbs_class_trib',
          mensagem: `cClassTrib ${cct.codigo} pertence ao CST ${cct.cst}.`,
        });
      }
    }
    // Códigos precisam estar ligados ao serviço quando a correlação cobre
    // aquela tabela (mesmo grupo do item da LC 116).
    if (
      dto.codigo_tributacao_nacional &&
      !erros.some((e) => e.campo === 'codigo_tributacao_nacional')
    ) {
      const rel = this.relacionados(dto.codigo_tributacao_nacional);
      const fora = (lista: string[] | null, valor?: string | null) =>
        !!valor && !!lista && !lista.includes(valor);
      if (fora(rel.nbs, dto.codigo_nbs)) {
        erros.push({
          campo: 'codigo_nbs',
          mensagem: 'Esta NBS não corresponde ao serviço escolhido.',
        });
      }
      if (fora(rel.cclasstrib, dto.ibscbs_class_trib)) {
        erros.push({
          campo: 'ibscbs_class_trib',
          mensagem: 'Este cClassTrib não se aplica ao serviço escolhido.',
        });
      }
      if (fora(rel.cindop, dto.ibscbs_ind_op)) {
        erros.push({
          campo: 'ibscbs_ind_op',
          mensagem: 'Este cIndOp não se aplica ao serviço escolhido.',
        });
      }
    }
    if (erros.length) {
      throw new UnprocessableEntityException({
        code: 'NFSE_SERVICO_CODIGO_INVALIDO',
        message: erros.map((e) => e.mensagem).join(' '),
        errors: erros,
      });
    }
  }
}
