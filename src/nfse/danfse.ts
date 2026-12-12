import { join } from 'node:path';
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import {
  ASSETS_DANFSE,
  dadosDanfse,
  type BlocoDanfse,
  type LinhaDanfse,
  type OpcoesDanfse,
} from './danfse-dados';

type Pdf = PDFKit.PDFDocument;

export type { OpcoesDanfse } from './danfse-dados';
export const REVISAO_DANFSE = 'v2-1-r2';
export const URL_CONSULTA_PUBLICA =
  'https://www.nfse.gov.br/ConsultaPublica/?tpc=1&chave=';

const A4_LARGURA = 595.28;
const A4_ALTURA = 841.89;
const BORDA = 5;
const ESQUERDA = 9;
const LARGURA = A4_LARGURA - ESQUERDA * 2;
const COLUNA = LARGURA / 4;
const RECUO = 3;
const CINZA = '#f2f2f2';
const FONTE = 'Helvetica';
const NEGRITO = 'Helvetica-Bold';

const TOPO_IDENTIFICACAO = 43;
const ALTURA_LINHA_ID = 20.5;
const TOPO_CORPO = TOPO_IDENTIFICACAO + 4 * ALTURA_LINHA_ID;
const ALTURA_CANHOTO = 21;
const MARGEM_CANHOTO = 25;
const LARGURA_TEXTO = LARGURA - 2 * RECUO;
// Versão horizontal distribuída na biblioteca de documentação do Portal da NFS-e.
const LOGO = join(ASSETS_DANFSE, 'logo-nfse.png');

function textoCurto(valor: string, limite: number): string {
  if (valor.length <= limite) return valor;
  return `${valor.slice(0, limite - 3).trimEnd()}...`;
}

function textoCorrente(valor: string): string {
  return valor.replace(/\s+/g, ' ').trim();
}

function escrever(
  doc: Pdf,
  valor: string,
  x: number,
  y: number,
  largura: number,
  opcoes: PDFKit.Mixins.TextOptions = {},
) {
  if (valor) doc.text(valor, x, y, { width: largura, lineGap: 0, ...opcoes });
}

function textoMedido(doc: Pdf, valor: string, largura: number): number {
  return valor ? doc.heightOfString(valor, { width: largura, lineGap: 0 }) : 0;
}

function medirLinha(doc: Pdf, linha: LinhaDanfse): number {
  let altura = 0;
  for (const campo of linha) {
    if (!campo) continue;
    const largura = COLUNA * (campo.colunas ?? 1) - RECUO * 2;
    const titulo = doc
      .font(NEGRITO)
      .fontSize(campo.valor === undefined ? 7 : 6);
    const alturaRotulo = textoMedido(titulo, campo.rotulo, largura);
    const conteudo = doc.font(FONTE).fontSize(7);
    const alturaValor =
      campo.valor === undefined
        ? 0
        : textoMedido(conteudo, campo.valor || '-', largura);
    altura = Math.max(altura, alturaRotulo + alturaValor);
  }
  return Math.max(altura + 3, 11);
}

function desenharLinha(
  doc: Pdf,
  linha: LinhaDanfse,
  y: number,
  altura: number,
  identificacao = false,
) {
  let x = ESQUERDA;
  for (const campo of linha) {
    const largura = COLUNA * (campo?.colunas ?? 1);
    if (campo) {
      if (campo.destaque)
        doc.rect(x, y + 0.3, largura, altura - 0.6).fill(CINZA);
      const larguraTexto = largura - RECUO * 2;
      doc
        .fillColor('black')
        .font(NEGRITO)
        .fontSize(identificacao || campo.valor === undefined ? 7 : 6);
      const alturaRotulo = textoMedido(doc, campo.rotulo, larguraTexto);
      escrever(doc, campo.rotulo, x + RECUO, y + 1.2, larguraTexto);
      if (campo.valor !== undefined) {
        doc.font(FONTE).fontSize(7);
        escrever(
          doc,
          campo.valor || '-',
          x + RECUO,
          y + 1.2 + alturaRotulo,
          larguraTexto,
        );
      }
    }
    x += largura;
  }
}

function divisoria(doc: Pdf, y: number) {
  doc
    .moveTo(ESQUERDA, y)
    .lineTo(ESQUERDA + LARGURA, y)
    .lineWidth(0.5)
    .stroke('black');
}

function prepararBlocos(doc: Pdf, blocos: BlocoDanfse[]) {
  return blocos.map((bloco) => {
    if (typeof bloco === 'string') return { aviso: bloco, altura: 10 };
    const linhas = bloco.map((linha) => ({
      linha,
      altura: medirLinha(doc, linha),
    }));
    return {
      linhas,
      altura: linhas.reduce((total, linha) => total + linha.altura, 0),
    };
  });
}

function desenharBlocos(
  doc: Pdf,
  blocos: ReturnType<typeof prepararBlocos>,
  y: number,
  divisoriaFinal = true,
) {
  for (const [index, bloco] of blocos.entries()) {
    if (bloco.linhas) {
      for (const { linha, altura } of bloco.linhas) {
        desenharLinha(doc, linha, y, altura);
        y += altura;
      }
    } else {
      doc.fillColor('black').font(FONTE).fontSize(7);
      escrever(doc, bloco.aviso, ESQUERDA, y + 1, LARGURA, { align: 'center' });
      y += bloco.altura;
    }
    if (divisoriaFinal || index < blocos.length - 1) divisoria(doc, y);
  }
  return y;
}

function desenharQr(doc: Pdf, url: string) {
  const { modules } = QRCode.create(url, { errorCorrectionLevel: 'M' });
  const x = (17.48 * 72) / 2.54;
  const y = (1.67 * 72) / 2.54;
  const largura = (1.52 * 72) / 2.54;
  const modulo = largura / modules.size;
  const margem = modulo * 4;
  doc
    .rect(x - margem, y - margem, largura + margem * 2, largura + margem * 2)
    .fill('white');
  for (let linha = 0; linha < modules.size; linha++) {
    for (let coluna = 0; coluna < modules.size; coluna++) {
      if (modules.get(linha, coluna)) {
        doc.rect(x + coluna * modulo, y + linha * modulo, modulo, modulo);
      }
    }
  }
  doc.fill('black');
  doc.link(
    x - margem,
    y - margem,
    largura + margem * 2,
    largura + margem * 2,
    url,
  );
  doc.font(FONTE).fontSize(6);
  escrever(
    doc,
    'A autenticidade desta NFS-e pode ser verificada pela leitura deste código QR ou pela consulta da chave de acesso no portal nacional da NFS-e',
    ESQUERDA + COLUNA * 3 + RECUO,
    y + largura + margem + 1,
    COLUNA - RECUO * 2,
    { link: url },
  );
}

function cabecalho(doc: Pdf, dados: ReturnType<typeof dadosDanfse>) {
  doc.rect(ESQUERDA, 8.5, LARGURA, 32.5).fill(CINZA);
  doc.image(LOGO, ESQUERDA + RECUO, 11, { width: 114 });
  doc.fillColor('black').font(NEGRITO).fontSize(9);
  const tituloX = ESQUERDA + COLUNA;
  const larguraTitulo = COLUNA * 2;
  const homologacao = dados.ambiente === '2';
  escrever(
    doc,
    'DANFSe v2.1\nDocumento Auxiliar da NFS-e',
    tituloX,
    homologacao ? 9 : 13,
    larguraTitulo,
    { align: 'center' },
  );
  if (homologacao) {
    doc.fillColor([0, 100, 100, 0]);
    escrever(doc, 'NFS-e SEM VALIDADE JURÍDICA', tituloX, 30, larguraTitulo, {
      align: 'center',
    });
  }
  doc.fillColor('black').font(FONTE).fontSize(8);
  const x = ESQUERDA + COLUNA * 3 + RECUO;
  const largura = COLUNA - RECUO * 2;
  const municipio = dados.municipio ? `Município: ${dados.municipio}` : '';
  escrever(doc, municipio, x, 8.5, largura);
  const alturaMunicipio = textoMedido(doc, municipio, largura);
  doc.fontSize(6);
  escrever(
    doc,
    `Ambiente Gerador: ${dados.ambienteGerador || '-'}\nTipo de Ambiente: ${dados.ambiente || '-'}`,
    x,
    8.5 + alturaMunicipio,
    largura,
  );
  divisoria(doc, 41);
  dados.identificacao.forEach((linha, i) =>
    desenharLinha(
      doc,
      linha,
      TOPO_IDENTIFICACAO + i * ALTURA_LINHA_ID,
      ALTURA_LINHA_ID,
      true,
    ),
  );
  desenharQr(doc, `${URL_CONSULTA_PUBLICA}${dados.chave}`);
  divisoria(doc, TOPO_CORPO);
}

function marcaDagua(doc: Pdf, marca: string, y: number) {
  const centro = A4_LARGURA / 2;
  doc.save().rotate(-30, { origin: [centro, y] });
  doc.fillColor('#a6a6a6').font(FONTE).fontSize(58);
  escrever(doc, marca, ESQUERDA, y - 29, LARGURA, { align: 'center' });
  doc.restore();
}

function canhoto(doc: Pdf, dados: ReturnType<typeof dadosDanfse>, y: number) {
  doc.rect(ESQUERDA, y, LARGURA, ALTURA_CANHOTO).lineWidth(1).stroke('black');
  for (const x of [ESQUERDA + COLUNA, ESQUERDA + 2 * COLUNA]) {
    doc
      .moveTo(x, y)
      .lineTo(x, y + ALTURA_CANHOTO)
      .stroke('black');
  }
  desenharLinha(
    doc,
    [
      { rotulo: 'DATA CIENTIFICAÇÃO' },
      { rotulo: 'IDENTIFICAÇÃO E ASSINATURA' },
      {
        rotulo: 'Nº NFS-e / CHAVE NFS-e',
        valor: `${dados.numero || '-'} / ${dados.chave}`,
        colunas: 2,
      },
    ],
    y,
    ALTURA_CANHOTO,
  );
}

/** DANFSe Padrão do XML autorizado, conforme o Anexo I da NT 008 v1.03. */
export async function gerarDanfse(
  xml: Buffer,
  opcoes: OpcoesDanfse,
): Promise<Buffer> {
  const dados = dadosDanfse(xml, opcoes);
  const timestamp = Date.parse(dados.geradaEm);
  const doc = new PDFDocument({
    autoFirstPage: false,
    margin: 0,
    info: {
      Title: `DANFSe ${dados.numero}`,
      Creator: 'Kontabb',
      CreationDate: new Date(Number.isFinite(timestamp) ? timestamp : 0),
    },
  });

  const anteriores = prepararBlocos(doc, [...dados.partes, dados.servico]);
  const totais = prepararBlocos(doc, dados.totais);
  const divisoes = [...anteriores, ...totais].reduce(
    (altura, bloco) => altura + bloco.altura,
    0,
  );
  doc.font(FONTE).fontSize(7);

  const blocoComplementos = dados.complementos.map(textoCorrente).join(' | ');
  const espacoDescricao = 15;
  const espacoComplementos = 16;
  const fixo =
    TOPO_CORPO +
    divisoes +
    espacoDescricao +
    espacoComplementos +
    MARGEM_CANHOTO +
    ALTURA_CANHOTO;
  let descricao = textoCurto(dados.descricaoServico || '-', 1300);
  if (
    fixo +
      textoMedido(doc, descricao, LARGURA_TEXTO) +
      textoMedido(doc, blocoComplementos, LARGURA_TEXTO) >
    A4_ALTURA
  ) {
    descricao = textoCorrente(descricao);
  }

  const descricaoAltura = textoMedido(doc, descricao, LARGURA_TEXTO);
  const alturaMinima =
    fixo + descricaoAltura + textoMedido(doc, blocoComplementos, LARGURA_TEXTO);
  const alturaPagina = Math.max(A4_ALTURA, alturaMinima);
  const limiteInfo = 2000 - blocoComplementos.length - 3;
  let infoContribuinte =
    limiteInfo > 16
      ? textoCurto(textoCorrente(dados.informacaoContribuinte), limiteInfo)
      : '';
  let complementos = [infoContribuinte, blocoComplementos]
    .filter(Boolean)
    .join(' | ');
  while (
    textoMedido(doc, complementos, LARGURA_TEXTO) >
    alturaPagina - fixo - descricaoAltura
  ) {
    infoContribuinte =
      infoContribuinte.length > 83
        ? textoCurto(infoContribuinte, infoContribuinte.length - 80)
        : '';
    complementos = [infoContribuinte, blocoComplementos]
      .filter(Boolean)
      .join(' | ');
    if (!infoContribuinte) break;
  }

  const partes: Buffer[] = [];
  doc.on('data', (p: Buffer) => partes.push(p));
  const fim = new Promise<Buffer>((resolve, reject) => {
    doc.once('end', () => resolve(Buffer.concat(partes)));
    doc.once('error', reject);
  });
  doc.addPage({ size: [A4_LARGURA, alturaPagina], margin: 0 });
  doc
    .rect(BORDA, BORDA, A4_LARGURA - BORDA * 2, alturaPagina - BORDA * 2)
    .lineWidth(1)
    .stroke('black');
  if (opcoes.cancelada) marcaDagua(doc, 'CANCELADA', alturaPagina / 2);
  if (opcoes.simulacao) {
    marcaDagua(
      doc,
      'SIMULAÇÃO',
      alturaPagina / 2 + (opcoes.cancelada ? 80 : 0),
    );
  }

  cabecalho(doc, dados);
  let y = desenharBlocos(doc, anteriores, TOPO_CORPO, false);
  doc.fillColor('black').font(NEGRITO).fontSize(6);
  escrever(doc, 'Descrição do Serviço', ESQUERDA + RECUO, y + 1, LARGURA_TEXTO);
  doc.font(FONTE).fontSize(7);
  escrever(doc, descricao, ESQUERDA + RECUO, y + 9, LARGURA_TEXTO);
  y += descricaoAltura + espacoDescricao;
  divisoria(doc, y);
  y = desenharBlocos(doc, totais, y);
  doc.font(NEGRITO).fontSize(7);
  escrever(
    doc,
    'INFORMAÇÕES COMPLEMENTARES',
    ESQUERDA + RECUO,
    y + 1,
    LARGURA_TEXTO,
  );
  doc.font(FONTE).fontSize(7);
  escrever(doc, complementos, ESQUERDA + RECUO, y + 14, LARGURA_TEXTO);
  canhoto(doc, dados, alturaPagina - MARGEM_CANHOTO - ALTURA_CANHOTO);

  doc.end();
  return fim;
}
