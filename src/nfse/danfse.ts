import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import { XMLParser } from 'fast-xml-parser';

type Pdf = PDFKit.PDFDocument;
type Registro = Record<string, unknown>;

const LEFT = 36;
const WIDTH = 595.28 - LEFT * 2;
const INK = '#172334';
const MUTED = '#536477';
const BORDER = '#cbd7e2';

/**
 * URL de consulta pública da NFS-e Nacional usada no QR Code.
 * Conferir com a revisão vigente da NT 008 durante a homologação.
 */
export const URL_CONSULTA_PUBLICA =
  'https://www.nfse.gov.br/ConsultaPublica/?tpc=1&chave=';

const parser = new XMLParser({
  ignoreAttributes: false,
  removeNSPrefix: true,
  parseTagValue: false,
  processEntities: true,
  htmlEntities: false,
});

function reg(v: unknown): Registro | null {
  return v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Registro)
    : null;
}
function txt(v: unknown): string {
  return typeof v === 'string' || typeof v === 'number' ? String(v) : '';
}
function moeda(v: string): string {
  if (!/^\d+(\.\d+)?$/.test(v)) return '—';
  const [i, f = ''] = v.split('.');
  return `R$ ${i.replace(/\B(?=(\d{3})+(?!\d))/g, '.')},${f.padEnd(2, '0').slice(0, 2)}`;
}
function documento(p: Registro | null): string {
  const cnpj = txt(p?.CNPJ);
  if (/^[0-9A-Z]{14}$/.test(cnpj)) {
    return cnpj.replace(/^(.{2})(.{3})(.{3})(.{4})(.{2})$/, '$1.$2.$3/$4-$5');
  }
  const cpf = txt(p?.CPF);
  return /^\d{11}$/.test(cpf)
    ? cpf.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4')
    : '—';
}
function data(v: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?/.exec(v);
  if (!m) return '—';
  return m[4]
    ? `${m[3]}/${m[2]}/${m[1]} ${m[4]}:${m[5]}`
    : `${m[3]}/${m[2]}/${m[1]}`;
}

export interface OpcoesDanfse {
  /** Situação oficial atual (evento de cancelamento aceito => CANCELADA). */
  cancelada: boolean;
  /** Ambiente da implantação que gerou o documento. */
  simulacao: boolean;
}

/**
 * DANFSe gerado a partir do XML autorizado (fonte única). Marca
 * "NFS-e SEM VALIDADE JURÍDICA" quando tpAmb = 2, "SIMULAÇÃO" na simulação e
 * "CANCELADA" com evento oficial aceito. Leiaute de referência: NT 008,
 * a conferir quadro a quadro na homologação.
 */
export async function gerarDanfse(
  xml: Buffer,
  opcoes: OpcoesDanfse,
): Promise<Buffer> {
  const texto = xml.toString('utf8');
  if (/<!DOCTYPE|<!ENTITY/i.test(texto)) throw new Error('XML inválido.');
  const raiz = reg(reg(parser.parse(texto))?.NFSe);
  const inf = reg(raiz?.infNFSe);
  const dps = reg(reg(inf?.DPS)?.infDPS);
  if (!inf || !dps) throw new Error('XML não é uma NFS-e Nacional.');
  const chave = txt(inf['@_Id']).replace(/^NFS/, '');
  const homologacao = txt(dps.tpAmb) === '2';
  const prest = reg(inf.emit) ?? reg(dps.prest);
  const toma = reg(dps.toma);
  const serv = reg(dps.serv);
  const cServ = reg(serv?.cServ);
  const valoresDps = reg(dps.valores);
  const vServ = txt(reg(valoresDps?.vServPrest)?.vServ);
  const tribMun = reg(reg(valoresDps?.trib)?.tribMun);
  const valoresNfse = reg(inf.valores);

  const qr = await QRCode.toBuffer(`${URL_CONSULTA_PUBLICA}${chave}`, {
    margin: 0,
    width: 160,
    errorCorrectionLevel: 'M',
  });

  const doc: Pdf = new PDFDocument({
    size: 'A4',
    margins: { top: LEFT, right: LEFT, bottom: 24, left: LEFT },
    info: { Title: `DANFSe ${txt(inf.nNFSe)}`, Creator: 'Kontabb' },
  });
  const partes: Buffer[] = [];
  doc.on('data', (p: Buffer) => partes.push(p));
  const fim = new Promise<Buffer>((ok, erro) => {
    doc.once('end', () => ok(Buffer.concat(partes)));
    doc.once('error', erro);
  });

  let y = LEFT;
  const titulo = (t: string) => {
    doc.rect(LEFT, y, WIDTH, 16).fillAndStroke('#eef3f7', BORDER);
    doc
      .fillColor(INK)
      .font('Helvetica-Bold')
      .fontSize(8)
      .text(t, LEFT + 6, y + 4);
    y += 20;
  };
  const campos = (pares: [string, string][], colunas = 2) => {
    const largura = WIDTH / colunas;
    pares.forEach(([rotulo, valor], i) => {
      const x = LEFT + (i % colunas) * largura;
      if (i % colunas === 0 && i > 0) y += 24;
      doc
        .fillColor(MUTED)
        .font('Helvetica')
        .fontSize(7)
        .text(rotulo, x + 4, y, { width: largura - 8 });
      doc
        .fillColor(INK)
        .font('Helvetica')
        .fontSize(9)
        .text(valor || '—', x + 4, y + 9, {
          width: largura - 8,
          ellipsis: true,
          height: 12,
        });
    });
    y += 30;
  };

  doc
    .fillColor(INK)
    .font('Helvetica-Bold')
    .fontSize(14)
    .text('DANFSe', LEFT, y);
  doc
    .font('Helvetica')
    .fontSize(8)
    .fillColor(MUTED)
    .text('Documento Auxiliar da NFS-e', LEFT, y + 17);
  doc.image(qr, LEFT + WIDTH - 70, y, { width: 70 });
  y += 30;
  campos(
    [
      ['Número da NFS-e', txt(inf.nNFSe)],
      ['Data/hora de processamento', data(txt(inf.dhProc))],
      ['Competência', data(txt(dps.dCompet))],
      ['Série / número da DPS', `${txt(dps.serie)} / ${txt(dps.nDPS)}`],
    ],
    4,
  );
  doc
    .fillColor(MUTED)
    .font('Helvetica')
    .fontSize(7)
    .text('Chave de acesso', LEFT + 4, y);
  doc
    .fillColor(INK)
    .font('Courier')
    .fontSize(9)
    .text(chave, LEFT + 4, y + 9);
  y += 28;

  titulo('PRESTADOR DO SERVIÇO');
  campos([
    ['Nome / razão social', txt(prest?.xNome)],
    ['CNPJ / CPF', documento(prest)],
    ['Inscrição municipal', txt(prest?.IM) || txt(reg(dps.prest)?.IM)],
    ['Município de emissão', txt(inf.xLocEmi)],
  ]);
  titulo('TOMADOR DO SERVIÇO');
  campos([
    ['Nome / razão social', txt(toma?.xNome)],
    ['CNPJ / CPF', documento(toma)],
    ['E-mail', txt(toma?.email)],
    [
      'Local da prestação',
      txt(inf.xLocPrestacao) || txt(reg(serv?.locPrest)?.cLocPrestacao),
    ],
  ]);
  titulo('SERVIÇO');
  campos([
    ['Código de tributação nacional', txt(cServ?.cTribNac)],
    ['Código NBS', txt(cServ?.cNBS)],
  ]);
  doc
    .fillColor(MUTED)
    .font('Helvetica')
    .fontSize(7)
    .text('Discriminação', LEFT + 4, y);
  doc
    .fillColor(INK)
    .font('Helvetica')
    .fontSize(9)
    .text(txt(cServ?.xDescServ), LEFT + 4, y + 9, { width: WIDTH - 8 });
  y = doc.y + 12;
  titulo('VALORES E TRIBUTAÇÃO');
  campos(
    [
      ['Valor do serviço', moeda(vServ)],
      [
        'Alíquota do ISSQN',
        txt(tribMun?.pAliq) ? `${txt(tribMun?.pAliq)}%` : '—',
      ],
      [
        'Retenção do ISSQN',
        txt(tribMun?.tpRetISSQN) === '1' ? 'Não retido' : 'Retido',
      ],
      ['Valor do ISSQN', moeda(txt(valoresNfse?.vISSQN))],
      ['Valor líquido', moeda(txt(valoresNfse?.vLiq) || vServ)],
      ['Município de incidência', txt(inf.xLocIncid)],
    ],
    3,
  );
  if (txt(inf.xOutInf)) {
    titulo('INFORMAÇÕES COMPLEMENTARES');
    doc
      .fillColor(INK)
      .font('Helvetica')
      .fontSize(8)
      .text(txt(inf.xOutInf), LEFT + 4, y, { width: WIDTH - 8 });
    y = doc.y + 12;
  }
  doc
    .fillColor(MUTED)
    .font('Helvetica')
    .fontSize(7)
    .text(
      `Consulte a autenticidade em ${URL_CONSULTA_PUBLICA.replace(/\?.*/, '')} com a chave de acesso.`,
      LEFT,
      780,
      { width: WIDTH, align: 'center' },
    );

  const marcas = [
    opcoes.cancelada ? 'CANCELADA' : null,
    opcoes.simulacao ? 'SIMULAÇÃO' : null,
    homologacao ? 'NFS-e SEM VALIDADE JURÍDICA' : null,
  ].filter((m): m is string => !!m);
  marcas.forEach((marca, i) => {
    doc.save();
    doc.rotate(-30, { origin: [297, 420] });
    doc
      .fillColor(marca === 'CANCELADA' ? '#b42318' : '#9a6700')
      .opacity(0.18)
      .font('Helvetica-Bold')
      .fontSize(marca.length > 12 ? 34 : 60)
      .text(marca, 0, 360 + i * 70, { width: 595, align: 'center' });
    doc.restore();
    doc.opacity(1);
  });
  doc.end();
  return fim;
}
