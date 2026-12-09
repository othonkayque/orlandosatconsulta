
const express = require('express');
const app = express();
//const PORT = 3000;
const PORT = process.env.PORT || 3000;


const SGP_URL = 'https://orlandosat.sgp.net.br';
const SGP_APP = 'teste_app';
//const SGP_TOKEN = 'a65663f9-2e79-4a92-916c-5fe9a2d8dcae';
const SGP_TOKEN = process.env.ORLANDOSAT_CONSULTA_TOKEN;

app.use(express.json());
app.use(express.static(__dirname));

app.post('/api/consultar', async (req, res) => {
  const docLimpo = (req.body.cpfcnpj || '').replace(/\D/g, '');

  if (docLimpo.length !== 11 && docLimpo.length !== 14) {
    return res.status(400).json({ erro: 'CPF ou CNPJ inválido.' });
  }

  const formData = new URLSearchParams({
    cpfcnpj: docLimpo,
    app: SGP_APP,
    token: SGP_TOKEN
  });

  try {
    // 1. Consulta cadastro e contratos
    const respCliente = await fetch(`${SGP_URL}/api/ura/consultacliente/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: formData.toString()
    });

    const textoCliente = await respCliente.text();
    let dados;

    try {
      dados = JSON.parse(textoCliente);
    } catch {
      return res.status(502).json({
        erro: `SGP respondeu inválido (Status ${respCliente.status}).`
      });
    }

    const contratos = Array.isArray(dados.contratos)
      ? dados.contratos
      : [];

    if (contratos.length === 0) {
      return res.status(404).json({
        erro: dados.msg || 'Cliente não encontrado no SGP.'
      });
    }

    // Verifica se o contrato está ativo/online
    const estaOnlineOuAtivo = contratos.some((c) => {
      const st = String(
        c.contratoStatus ??
        c.status_contrato ??
        c.status ?? ''
      ).toLowerCase();

      return (
        c.contratoStatus === 1 ||
        st === '1' ||
        st.includes('ativo') ||
        st.includes('liberado') ||
        c.online === true ||
        c.servico_online === true
      );
    });

    // 2. Consulta faturas e títulos financeiros
    const contratoId =
      contratos[0]?.contrato ||
      contratos[0]?.contrato_id ||
      contratos[0]?.id ||
      '';

    const formTitulos = new URLSearchParams({
      cpfcnpj: docLimpo,
      app: SGP_APP,
      token: SGP_TOKEN
    });

    if (contratoId) {
      formTitulos.append('contrato', String(contratoId));
    }

    const [resp2Via, respTitulos] = await Promise.all([
      fetch(`${SGP_URL}/api/ura/fatura2via/`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: formTitulos.toString()
      }).then((r) => r.json()).catch(() => ({})),

      fetch(`${SGP_URL}/api/ura/titulos/`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: formTitulos.toString()
      }).then((r) => r.json()).catch(() => ({}))
    ]);

    // Junta os títulos de todas as fontes e remove duplicados
    const listaBruta = [
      ...(Array.isArray(resp2Via.titulos) ? resp2Via.titulos : []),
      ...(Array.isArray(resp2Via.faturas) ? resp2Via.faturas : []),
      ...(Array.isArray(resp2Via) ? resp2Via : []),
      ...(Array.isArray(respTitulos.titulos) ? respTitulos.titulos : []),
      ...(Array.isArray(respTitulos) ? respTitulos : []),
      ...(Array.isArray(dados.titulos) ? dados.titulos : []),
      ...contratos.flatMap((c) =>
        Array.isArray(c.titulos) ? c.titulos : []
      )
    ];

    const mapaUnico = new Map();

    listaBruta.forEach((t) => {
      if (t && typeof t === 'object') {
        const chave = t.id || t.numeroDocumento || JSON.stringify(t);
        mapaUnico.set(chave, t);
      }
    });

    const todosTitulos = Array.from(mapaUnico.values());

    // Nome do cliente
    const nome =
      todosTitulos[0]?.clienteNome ||
      contratos[0]?.clienteNome ||
      contratos[0]?.razaosocial ||
      contratos[0]?.nome ||
      dados.nome ||
      'Cliente Localizado';

    // Converte datas do SGP
    function parseDataSGP(raw) {
      if (!raw) return null;

      const str = String(raw)
        .trim()
        .split(' ')[0]
        .split('T')[0];

      let dia, mes, ano;

      if (str.includes('-')) {
        [ano, mes, dia] = str.split('-').map(Number);
      } else if (str.includes('/')) {
        [dia, mes, ano] = str.split('/').map(Number);
      }

      if (!ano || !mes || !dia) return null;

      return {
        dia,
        mes,
        ano,
        date: new Date(ano, mes - 1, dia, 0, 0, 0, 0),
        formatada:
          `${String(dia).padStart(2, '0')}/` +
          `${String(mes).padStart(2, '0')}/${ano}`
      };
    }

    const hoje = new Date();
    hoje.setHours(0, 0, 0, 0);

    const mesAtual = hoje.getMonth() + 1;
    const anoAtual = hoje.getFullYear();

    // Filtra somente faturas não pagas e não canceladas
    const todasEmAberto = todosTitulos
      .filter((t) => {
        const status = String(
          t.status || t.situacao || ''
        ).trim().toLowerCase();

        const temPagamento = String(
          t.dataPagamento || t.datapagamento || ''
        ).trim() !== '';

        const estaPagoOuCancelado =
          temPagamento ||
          status === 'pago' ||
          status === 'p' ||
          status === 'liquidado' ||
          status === 'cancelado' ||
          status === 'c';

        return !estaPagoOuCancelado;
      })
      .map((t) => {
        const vencInfo = parseDataSGP(
          t.dataVencimento ||
          t.datavencimento ||
          t.vencimento
        );

        const status = String(
          t.status || t.situacao || ''
        ).toLowerCase();

        const vencida =
          status.includes('vencido') ||
          status.includes('atraso') ||
          (vencInfo ? vencInfo.date < hoje : false);

        return {
          id: t.id,
          numeroDocumento: t.numeroDocumento,
          vencimento: vencInfo ? vencInfo.formatada : '-',
          mes: vencInfo ? vencInfo.mes : null,
          ano: vencInfo ? vencInfo.ano : null,
          dataOrdenacao: vencInfo
            ? vencInfo.date.getTime()
            : 0,
          valor: Number(t.valorCorrigido || t.valor || 0),
          codigoPix: t.codigoPix || t.codigopix || '',
          vencida
        };
      })
      .sort((a, b) => a.dataOrdenacao - b.dataOrdenacao);

    // 3. Localiza a fatura em aberto do mês atual
    const boletoMesAtual = todasEmAberto.find(
      (f) => f.mes === mesAtual && f.ano === anoAtual
    ) || null;

    // 4. Localiza faturas atrasadas de meses anteriores
    const atrasadosAnteriores = todasEmAberto.filter(
      (f) =>
        f.ano !== null &&
        (
          f.ano < anoAtual ||
          (f.ano === anoAtual && f.mes < mesAtual)
        )
    );

    // 5. PRIORIDADE DE PAGAMENTO
    // Seleciona a fatura mais antiga em atraso.
    // Se não houver atraso, seleciona a fatura atual.
    const boletoParaPagamento =
      atrasadosAnteriores[0] || boletoMesAtual;

    const possuiDebito =
      atrasadosAnteriores.length > 0 ||
      Boolean(boletoMesAtual?.vencida);

    let textoFinanceiro = 'Cliente em dia';

    if (atrasadosAnteriores.length > 0) {
      textoFinanceiro =
        `Cliente em atraso (${atrasadosAnteriores.length} fatura(s) de meses anteriores)`;
    } else if (boletoMesAtual?.vencida) {
      textoFinanceiro =
        'Cliente em atraso (fatura deste mês vencida)';
    }

    // 6. Logs para conferência
    console.log('=== NOVA CONSULTA ===');
    console.log('Cliente:', nome);

    console.log(
      'Status:',
      estaOnlineOuAtivo ? 'Online' : 'Inativo',
      '| Financeiro:',
      textoFinanceiro
    );

    console.log(
      'Boleto selecionado para pagamento:',
      JSON.stringify(boletoParaPagamento, null, 2)
    );

    console.log(
      'Boleto Mês Atual:',
      JSON.stringify(boletoMesAtual, null, 2)
    );

    console.log(
      'Atrasados Meses Anteriores:',
      atrasadosAnteriores.length
    );

    // 7. Retorna os dados para o frontend
    return res.json({
      nome,
      online: estaOnlineOuAtivo,
      emDia: !possuiDebito,
      textoConexao: estaOnlineOuAtivo
        ? 'Cliente online'
        : 'Cliente inativo',
      textoFinanceiro,
      boletoMesAtual,
      boletoParaPagamento,
      possuiAtrasoAnterior: atrasadosAnteriores.length > 0,
      qtdAtrasadosAnteriores: atrasadosAnteriores.length,
      atrasadosAnteriores
    });

  } catch (err) {
    console.error('ERRO DETALHADO:', err);

    return res.status(502).json({
      erro: `Erro ao consultar o SGP: ${err.message}`
    });
  }
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Servidor rodando em http://localhost:${PORT}`);
});
