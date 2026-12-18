export function validatorEmail(link: string, assets: string) {
  const subject = 'Conheça o Validador de IBS e CBS da Kontabb';
  const intro =
    'Está revisando o cadastro fiscal dos seus produtos? A Kontabb criou uma ferramenta para ajudar você a conferir os códigos CST e cClassTrib de IBS e CBS a partir do NCM da mercadoria.';
  const steps = [
    {
      title: 'Abra o validador',
      instruction:
        'Na aba Consulta, tenha em mãos o NCM ou a descrição do produto.',
      image: 'validador_ibs_cbs.jpg',
      alt: 'Tela inicial do validador no site da Kontabb',
    },
    {
      title: 'Encontre a mercadoria',
      instruction:
        'Digite o NCM ou o nome do produto, como “arroz”. Selecione a descrição correspondente, confira os dados da operação e clique em “Consultar NCM”.',
      image: 'validador_ibs_cbs_busca.jpg',
      alt: 'Busca por arroz com a lista de códigos NCM e descrições',
    },
    {
      title: 'Confira as possibilidades',
      instruction:
        'Compare os códigos sugeridos e leia as condições de cada hipótese. Um mesmo NCM pode apresentar mais de uma opção.',
      image: 'validador_ibs_cbs_resultado.jpg',
      alt: 'Resultado com hipóteses de tributação, CST, cClassTrib e referências legais',
    },
  ];
  const note =
    'A consulta é orientativa. Se tiver dúvidas sobre qual opção se aplica à sua operação, fale com a equipe da Kontabb antes de alterar o cadastro.';
  const text = [
    'Olá!',
    intro,
    link,
    ...steps.map(
      (step, index) => `${index + 1}. ${step.title}\n${step.instruction}`,
    ),
    note,
    'Kontabb · Contabilidade Borges',
  ].join('\n\n');
  const body = `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
      <tr><td style="font-size:23px;line-height:1.25;font-weight:bold;color:#103454">Conheça o Validador de IBS e CBS</td>
      <td width="100"><img src="${assets}/mascote/mascote_kontabb_apresentando.png" width="100" alt="" style="display:block;height:auto"></td></tr>
    </table>
    <p style="line-height:1.6">Olá! ${intro}</p>
    <p style="text-align:center;margin:24px 0"><a href="${link}" target="_blank" rel="noopener noreferrer" style="display:inline-block;background:#135794;border:14px solid #135794;border-radius:8px;color:white;font-weight:bold;text-decoration:none">Acessar o validador</a></p>
    ${steps
      .map(
        (step, index) => `
      <h2 style="margin:28px 0 8px;color:#103454;font-size:18px">${index + 1}. ${step.title}</h2>
      <p style="margin:0 0 14px;line-height:1.6">${step.instruction}</p>
      <a href="${assets}/email/${step.image}" target="_blank" rel="noopener noreferrer">
        <img src="${assets}/email/${step.image}" width="500" alt="${step.alt}" style="display:block;width:100%;max-width:500px;height:auto;border:0;margin:auto">
      </a>`,
      )
      .join('')}
    <p style="padding:16px;background:#eff6ff;line-height:1.6;color:#103454">${note}</p>
    <a href="${link}" target="_blank" rel="noopener noreferrer" style="color:#135794">Consultar uma mercadoria</a>`;
  return { subject, text, body };
}
