# Painel Financeiro Open

<p align="left">
  <a href="https://github.com/Gustavo13Cs/painel-financeiro-open/actions/workflows/ci.yml">
    <img src="https://github.com/Gustavo13Cs/painel-financeiro-open/actions/workflows/ci.yml/badge.svg" alt="Verificações CI" />
  </a>
  <img src="https://img.shields.io/badge/Next.js-16-000000?logo=nextdotjs&logoColor=white" alt="Next.js 16" />
  <img src="https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/PostgreSQL-17-4169E1?logo=postgresql&logoColor=white" alt="PostgreSQL 17" />
  <img src="https://img.shields.io/badge/Drizzle-ORM-C5F74F?logo=drizzle&logoColor=black" alt="Drizzle ORM" />
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/Licen%C3%A7a-MIT-10B981" alt="Licença MIT" />
  </a>
</p>

**Aplicação web auto-hospedada de finanças pessoais para proprietário único**, projetada para consolidar orçamento mensal, contas a pagar, cartões de crédito, assinaturas recorrentes, parcelamentos, investimentos e planilhas em um único ambiente privado — sem duplicar despesas entre previsões e faturas reais.

[Funcionalidades](#funcionalidades) · [Telas do sistema](#telas-do-sistema) · [Teste rápido (Demo)](#teste-rápido-com-dados-fictícios) · [Instalação](#instalação-para-uso-próprio) · [Arquitetura](#arquitetura-e-stack) · [Desenvolvimento](#desenvolvimento-e-testes) · [Segurança](#segurança-e-privacidade)

---

![Visão do mês no Painel Financeiro Open com dados fictícios](docs/assets/visao-do-mes.png)
<sub>*Tela real da **Visão do mês** (`/painel`) executada localmente com dados fictícios.*</sub>

---

## Por que este projeto existe?

> **Cenário comum:** uma assinatura de R$ 100 já está prevista no seu orçamento do mês. Quando a cobrança finalmente chega na fatura do cartão, o que acontece com o total de despesas?

**A despesa continua em R$ 100.** O Painel Financeiro Open identifica automaticamente a cobrança pelo cartão, mês de competência e estabelecimento, substituindo a previsão pelo valor real sem somá-lo duas vezes. Quando há mais de uma transação candidata, o caso é encaminhado para revisão manual. Além disso, a quitação da fatura permanece independente do orçamento — registrar um pagamento apenas documenta o que ocorreu na instituição financeira.

---

## Telas do sistema

Todas as capturas abaixo foram geradas diretamente da aplicação em execução com dados sintéticos.

### Assinaturas recorrentes e divisão com terceiros

Acompanhe compromissos mensais por cartão, identifique automaticamente quando a cobrança cai na fatura (`Prevista` → `Cobrança identificada`) e separe a sua parte dos valores compartilhados com terceiros.

![Tela de Assinaturas nos cartões com dados fictícios](docs/assets/assinaturas.png)

### Análises de consumo e Carteira de investimentos

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/assets/analises.png">
        <img src="docs/assets/analises.png" alt="Tela de Análises — Previsto x Realizado" />
      </a>
      <br />
      <strong>Análises — Previsto × realizado (<code>/analises</code>)</strong><br />
      <sub>Compara o orçamento previsto com o consumo confirmado por categoria, separando débitos, estornos e previsões pendentes.</sub>
    </td>
    <td width="50%" valign="top">
      <a href="docs/assets/investimentos.png">
        <img src="docs/assets/investimentos.png" alt="Tela de Carteira de Investimentos" />
      </a>
      <br />
      <strong>Investimentos (<code>/investimentos</code>)</strong><br />
      <sub>Organiza posições manuais em renda fixa, ações, FIIs e ETFs por instituição, com histórico de movimentações e acompanhamento de mercado.</sub>
    </td>
  </tr>
</table>

---

## Funcionalidades

| Módulo | Rota | O que faz |
| --- | --- | --- |
| **Visão do mês** | `/painel` | Consolida entradas, despesas previstas, obrigações pagas/em aberto, percentual comprometido da receita e sobra projetada (estimativa orçamentária, distinta do saldo bancário). |
| **Contas** | `/contas` | Gerencia despesas fixas e avulsas por vencimento, com marcação rápida de quitação e histórico de pagamentos. |
| **Cartões e Assinaturas** | `/cartoes`, `/cartoes/assinaturas` | Agrupa compras, faturas e compromissos recorrentes por cartão. Substitui previsões quando a cobrança é identificada e suporta divisão de valores com terceiros. |
| **Compras e Parcelas** | `/compras`, `/parcelas` | Registra lançamentos manuais ou importados, ajusta categorias, separa responsabilidade de terceiros e projeta parcelas futuras mês a mês. |
| **Faturas** | `/faturas` | Acompanha faturas fechadas e prévias em aberto por cartão, conferência de valores e registro de pagamentos. |
| **Análises** | `/analises` | Separa o consumo confirmado por categoria do que ainda está previsto no mês. |
| **Investimentos e Mercado** | `/investimentos`, `/mercado` | Consolida posições manuais da carteira e lista ativos acompanhados com referências de mercado. |
| **Google Sheets** | `/planejamento`, `/integracoes` | Sincronização bidirecional dos meses ativos preservando fórmulas, com detecção e resolução de conflitos e geração automática de contas mensais. Veja o [modelo de planilha](docs/planilha.md). |
| **Meu Pluggy** | `/integracoes` | Consulta compras e faturas de conexões autorizadas (atualmente preparado para Nubank e Mercado Pago, conforme disponibilidade do provedor). |

> [!NOTE]
> A projeção unificada de contas, cartões e planilha inicia em **janeiro de 2027**; meses anteriores utilizam registros manuais. A aplicação **não movimenta dinheiro nem envia ordens de pagamento** — todo pagamento continua sendo feito diretamente na sua instituição financeira.

---

## Teste rápido com dados fictícios

Você pode testar a lógica de conciliação do painel localmente em poucos minutos, sem precisar de conta Google, credenciais bancárias ou arquivo `.env`.

**Pré-requisitos:** Docker e Docker Compose v2.24+ (em modo Linux).

```sh
git clone https://github.com/Gustavo13Cs/painel-financeiro-open.git
cd painel-financeiro-open
docker compose -f compose.demo.yaml up -d --build --wait
```

Acesse **[http://127.0.0.1:3317](http://127.0.0.1:3317)** e alterne entre **Antes** e **Depois** para verificar como a cobrança na fatura substitui a previsão sem duplicar o orçamento. A demonstração executa os mesmos serviços de domínio da aplicação sobre um PostgreSQL temporário em memória.

Para encerrar a demonstração:

```sh
docker compose -f compose.demo.yaml down
```

Consulte [docs/demo.md](docs/demo.md) para detalhes do cenário simulado.

---

## Instalação para uso próprio

Cada instalação atende **um único proprietário** autenticado via Google (OpenID Connect) com persistência em PostgreSQL. As integrações com Google Sheets e Meu Pluggy são opcionais.

1. **Autenticação:** configure um cliente OAuth 2.0 no Google Cloud e obtenha o identificador `sub` da conta proprietária.
2. **Ambiente:** copie `.env.example` para `.env.local` e preencha os segredos (`AUTH_SECRET`, `CRON_SECRET`, `INTEGRATION_ENCRYPTION_KEY`) e credenciais OAuth.
3. **Subida com Docker Compose:**
   ```sh
   docker compose --env-file .env.local up -d --build --wait
   ```
4. **Integrações opcionais:** conecte sua planilha anual seguindo [docs/planilha.md](docs/planilha.md) e, se desejar, configure o Meu Pluggy em `.env.pluggy.local`.

👉 Siga o passo a passo completo em **[docs/configuracao.md](docs/configuracao.md)** (use uma instalação separada da demonstração).

---

## Arquitetura e stack

O projeto é estruturado como um **monólito modular** em Next.js (App Router) e TypeScript, priorizando precisão financeira e previsibilidade:

- **Aritmética exata em centavos inteiros (`bigint`)** — evita erros de ponto flutuante em somas, rateios e projeções.
- **Identidade do proprietário resolvida no servidor** — toda consulta e mutação é isolada por `owner_id` verificado na sessão.
- **Operações idempotentes e revisões otimistas** — chaves de operação e versões protegem contra envios duplicados e edições concorrentes.

| Camada | Tecnologias |
| --- | --- |
| **Framework & UI** | Next.js 16 (App Router), React 19, TypeScript 5.9, Lucide Icons, Geist Font |
| **Banco de dados** | PostgreSQL 17, Drizzle ORM (`drizzle-kit` para migrações) |
| **Autenticação & Validação** | NextAuth v4 (Google OIDC), Zod v4 |
| **Qualidade & Testes** | ESLint 9, Vitest (unitários e integração), Playwright (E2E) |
| **Infraestrutura local** | Docker Compose, scripts de sincronização e backup local/remoto |

### Pontos de entrada relevantes no código

- [`src/modules/subscriptions/domain/subscription.ts`](src/modules/subscriptions/domain/subscription.ts) — identificação de cobranças recorrentes e separação de casos ambíguos para revisão.
- [`src/modules/subscriptions/domain/subscription-projection.ts`](src/modules/subscriptions/domain/subscription-projection.ts) — projeção de cartões sem somar novamente compras já presentes na fatura.
- [`src/server/overview-composition.ts`](src/server/overview-composition.ts) — composição da visão mensal unificada e sincronização segura do total de cartões com a planilha.
- [`tests/e2e/subscriptions.spec.ts`](tests/e2e/subscriptions.spec.ts) — testes de navegador exercitando a transição da previsão para a cobrança real.

---

## Desenvolvimento e testes

**Requisitos:** Node.js 24 (`>=24 <25`) e npm 11 (`>=11 <12`).

```sh
npm ci
npm run check   # lint + typecheck + testes unitários
npm run build   # build de produção Next.js
```

| Comando | Descrição |
| --- | --- |
| `npm run dev` | Inicia o servidor de desenvolvimento local |
| `npm run check` | Executa ESLint, verificação de tipos TypeScript e testes unitários (Vitest) |
| `npm run test:integration` | Executa testes de integração contra `TEST_DATABASE_URL` |
| `npm run test:e2e` | Executa testes de navegador (Playwright) contra `E2E_DATABASE_URL` |
| `npm run db:migrate` | Aplica as migrações Drizzle no banco configurado |
| `npm run backup:create` | Gera cópia de segurança local do banco |

> [!WARNING]
> Os testes de integração e E2E **limpam e alteram dados** das tabelas. Utilize exclusivamente bancos PostgreSQL descartáveis: configure `TEST_DATABASE_URL` para integração e `E2E_DATABASE_URL` (terminando em `_e2e`) para Playwright. Antes dos testes E2E, instale o navegador com `npx playwright install chromium`. Veja a preparação completa no [workflow de CI](.github/workflows/ci.yml).

---

## Segurança e privacidade

- Nunca versione arquivos `.env*`, tokens, chaves de criptografia ou dumps de banco.
- Mantenha as portas locais (`3000`, `5432`, `3317`) restritas ao loopback (`127.0.0.1`).
- Ao abrir issues ou pull requests, **use somente dados fictícios** e inclua testes que demonstrem o comportamento esperado.

Leia a política completa em **[SECURITY.md](SECURITY.md)**.

---

## Licença e integrações

Distribuído sob a **[licença MIT](LICENSE)**. Consulte também os [avisos de terceiros](docs/third-party-notices.md).

A licença do código não concede contas nem acesso a serviços externos. O conector [Meu Pluggy para uso pessoal](https://docs.pluggy.ai/en/docs/guides/meu-pluggy-personal-use) destina-se exclusivamente ao acesso aos próprios dados, sem finalidade comercial, sujeito aos termos de cada provedor.
