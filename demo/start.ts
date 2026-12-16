import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { formatMoney } from "@/shared/money/money";
import { prepareScenario } from "./scenario.ts";

const { before, after } = await prepareScenario();

function render({ subscription, invoice, income, expense, surplus }: typeof before) {
  const observed = subscription.state === "observed";
  const label = observed ? "Cobrança identificada" : "Prevista";
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${label} · Painel financeiro</title>
  <link rel="stylesheet" href="/demo.css">
</head>
<body>
  <header><div>
    <strong><svg width="28" height="28" viewBox="0 0 28 28" aria-hidden="true">
      <path d="M6 22v-5m8 5V11m8 11V5" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round"/>
    </svg>Painel financeiro</strong>
    <span>Exemplo fictício</span>
  </div></header>
  <main>
    <div class="title">
      <div><small>Janeiro de 2027</small><h1>Visão do mês</h1></div>
      <nav aria-label="Importação da fatura">
        <a href="/" ${!observed ? 'aria-current="page"' : ""}>Antes</a>
        <a href="/depois" ${observed ? 'aria-current="page"' : ""}>Depois</a>
      </nav>
    </div>
    <dl class="ledger">
      <div><dt>Entradas do mês</dt><dd>${formatMoney(income)}</dd></div>
      <div><dt>Despesas previstas</dt><dd>${formatMoney(expense)}</dd></div>
      <div><dt>Sobra projetada</dt><dd>${formatMoney(surplus)}</dd></div>
    </dl>
    <div class="columns">
      <section aria-labelledby="subscriptions">
        <h2 id="subscriptions">Assinaturas</h2>
        <div class="item">
          <div><h3>Clube de leitura</h3><span>Cartão pessoal · mensal</span></div>
          <strong>${formatMoney(subscription.personalCents)}</strong>
        </div>
        <span class="status ${observed ? "found" : ""}">${label}</span>
        <p>${observed
          ? "A cobrança na fatura substituiu a previsão. A despesa continua contando uma única vez."
          : "A assinatura já entra no orçamento, mesmo antes de aparecer na fatura."}</p>
      </section>
      <section aria-labelledby="invoice">
        <h2 id="invoice">Fatura do cartão</h2>
        ${invoice ? `<dl class="bill">
          <div><dt>Total da fatura</dt><dd>${formatMoney(invoice.amountCents)}</dd></div>
          <div><dt>Pagamento registrado</dt><dd>${formatMoney(invoice.paidCents)}</dd></div>
          <div><dt>Em aberto</dt><dd>${formatMoney(invoice.remainingCents)}</dd></div>
        </dl>` : `<p>A fatura ainda não chegou. Selecione <a href="/depois">Depois</a> para ver o que muda com a importação.</p>`}
      </section>
    </div>
    <details>
      <summary>Como o painel chegou a esse valor?</summary>
      <p>A planilha simulada fornece as entradas do mês. A única despesa é a assinatura.
      Quando uma cobrança corresponde ao cartão, ao mês e ao nome cadastrado,
      o painel passa a usar o valor da fatura. Se houver mais de uma correspondência, pede revisão.</p>
      <p>A sobra é uma projeção do orçamento. O saldo disponível no banco pode ser diferente.</p>
    </details>
    <footer>Simulação local de leitura. Nenhuma conexão com bancos ou com o Google Sheets.</footer>
  </main>
</body>
</html>`;
}

// Publish only the two precomputed pages. No routes from the real app, session,
// credentials, client data or database connections are exposed to requests.
const pages = new Map([["/", render(before)], ["/depois", render(after)]]);
const style = readFileSync("demo/demo.css");
const font = readFileSync("node_modules/@fontsource-variable/geist/files/geist-latin-wght-normal.woff2");
createServer((req, res) => {
  res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { Allow: "GET, HEAD" }).end();
    return;
  }
  const path = req.url ?? "";
  const page = pages.get(path);
  if (page) res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(page);
  else if (path === "/demo.css") res.writeHead(200, { "Content-Type": "text/css; charset=utf-8" }).end(style);
  else if (path === "/geist.woff2") res.writeHead(200, { "Content-Type": "font/woff2" }).end(font);
  else if (path === "/favicon.ico") res.writeHead(204).end();
  else res.writeHead(404).end();
}).listen(3317, "0.0.0.0");
