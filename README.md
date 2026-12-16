# Painel Financeiro Open

[![Verificações](https://github.com/Gustavo13Cs/painel-financeiro-open/actions/workflows/ci.yml/badge.svg)](https://github.com/Gustavo13Cs/painel-financeiro-open/actions/workflows/ci.yml) · [Demonstração](docs/demo.md) · [Configurar o painel](docs/configuracao.md) · [Licença MIT](LICENSE)

Uma assinatura de R$ 100 já está prevista para o mês. Quando a cobrança chega na fatura, o que acontece com o orçamento?

**A despesa continua em R$ 100.** O painel identifica a cobrança do mesmo cartão, mês e estabelecimento e substitui a previsão. Se houver mais de uma candidata, a correspondência fica para revisão. A fatura pode continuar em aberto.

![Demonstração com orçamento e cobrança de uma assinatura fictícia](docs/assets/demonstracao.png)

## Teste com dados fictícios

Com Docker e Docker Compose v2.24 ou superior em modo Linux, execute os comandos abaixo em um terminal.

```sh
git clone https://github.com/Gustavo13Cs/painel-financeiro-open.git
cd painel-financeiro-open
docker compose -f compose.demo.yaml up -d --build --wait
```

Abra [a demonstração local](http://127.0.0.1:3317) e alterne entre **Antes** e **Depois**. Confira as despesas, a sobra projetada e o valor em aberto. A demonstração usa as regras do aplicativo em uma tela de leitura com PostgreSQL temporário. Nenhuma conta do Google ou de banco é necessária. Para encerrar, use `docker compose -f compose.demo.yaml down`.

## Para usar com suas próprias contas

Cada instalação atende **um proprietário**. A aplicação completa requer Google para autenticação e PostgreSQL para os registros. A planilha e as consultas bancárias são opcionais. Siga o [guia de configuração](docs/configuracao.md) em uma instalação separada da demonstração.

| Área | O que o painel faz |
| --- | --- |
| Orçamento | Separa receita, despesa, vencimento, quitação e sobra projetada. A sobra é uma estimativa do mês, distinta do saldo da conta. |
| Cartões | Reúne compras, parcelas e assinaturas por fatura. Uma compra pode pertencer a um mês diferente daquele em que foi feita. |
| Google Sheets | Sincroniza os meses ativos nos dois sentidos, preserva fórmulas e sinaliza conflitos. Consulte o [modelo de planilha](docs/planilha.md). |
| Meu Pluggy | Consulta compras e faturas de conexões autorizadas. A configuração atual espera dois itens, Nubank e Mercado Pago. A atualização dos dados depende do provedor. |
| Análises | Separa o consumo confirmado por categoria do que ainda está previsto. |
| Investimentos | Organiza posições manuais e consulta referências de mercado. |

A projeção unificada de contas, cartões e planilha começa em **janeiro de 2027**. Nos meses anteriores, o resumo usa registros manuais. Registrar um pagamento no painel apenas documenta o que ocorreu na instituição. A aplicação não movimenta dinheiro nem envia ordens.

## Como funciona

O projeto é um monólito modular em Next.js e TypeScript, com PostgreSQL e Drizzle. Os cálculos internos usam centavos inteiros. A identidade do proprietário é resolvida no servidor.

- [Assinaturas](src/modules/subscriptions/domain/subscription.ts) identifica cobranças e separa casos ambíguos.
- [Projeção do cartão](src/modules/subscriptions/domain/subscription-projection.ts) incorpora compromissos sem somar novamente compras que já estão na fatura.
- [Visão do mês](src/server/overview-composition.ts) reúne as fontes. Quando os dados estão conferidos e a célula permite edição, sincroniza o total de cartões com a planilha.
- [Testes de navegador](tests/e2e/subscriptions.spec.ts) exercitam a passagem da previsão para a cobrança.

## Desenvolvimento

Use Node.js 24 e npm 11. Instale com `npm ci`. Execute `npm run check` para lint, TypeScript e testes unitários e `npm run build` para compilar.

Os testes de integração e navegador alteram dados. **Use somente bancos descartáveis.** Configure `TEST_DATABASE_URL` para um PostgreSQL exclusivo de testes e `E2E_DATABASE_URL` para outro banco terminado em `_e2e`. Depois execute `npm run test:integration`, `npx playwright install chromium` e `npm run test:e2e`. O [workflow de verificação](.github/workflows/ci.yml) mostra a preparação dos dois bancos.

Contribuições são bem-vindas. Descreva o cenário, use dados inventados e inclua um teste para demonstrar o comportamento. Consulte [segurança e privacidade](SECURITY.md) antes de enviar exemplos.

## Licença e integrações

Código do projeto sob [licença MIT](LICENSE). Veja os [avisos de terceiros](docs/third-party-notices.md). A licença do código não concede contas ou acesso a serviços. O conector [Meu Pluggy para uso pessoal](https://docs.pluggy.ai/en/docs/guides/meu-pluggy-personal-use) destina-se ao acesso aos próprios dados, sem uso comercial. Cada serviço tem termos próprios.
