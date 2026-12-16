"use client";

import { useEffect, useState } from "react";
import { buildMarketWidgetUrl, type MarketWidgetKind } from "@/modules/market/domain/widgets";

type WidgetState = "connecting" | "opened" | "uncertain" | "failed";

function MarketWidget({ kind, symbol, title, siteOrigin, className = "" }: {
  kind: MarketWidgetKind;
  siteOrigin: string;
  symbol: string;
  title: string;
  className?: string;
}) {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<WidgetState>("connecting");

  useEffect(() => {
    const timeout = window.setTimeout(() => {
      setState(current => current === "connecting" ? "uncertain" : current);
    }, 20_000);
    return () => window.clearTimeout(timeout);
  }, [attempt]);

  function retry() {
    setState("connecting");
    setAttempt(current => current + 1);
  }

  const message = state === "connecting"
    ? "Os dados são exibidos diretamente pelo TradingView."
    : state === "failed"
      ? "O painel externo não abriu. Tente novamente."
      : state === "uncertain"
        ? "Se o painel estiver indisponível, você pode tentar novamente."
        : "Se os dados não aparecerem, tente novamente ou consulte outro código.";

  return (
    <div className={`market-widget ${className}`}>
      <div className="market-widget-frame">
        <iframe
          key={attempt}
          src={buildMarketWidgetUrl(kind, symbol, siteOrigin)}
          title={title}
          loading={kind === "advanced-chart" ? "eager" : "lazy"}
          sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox"
          referrerPolicy="no-referrer"
          allowFullScreen
          onLoad={() => setState("opened")}
          onError={() => setState("failed")}
        />
      </div>
      <div className="market-widget-help">
        <p role="status" aria-live="polite">{message}</p>
        <button type="button" className="text-link" onClick={retry} aria-label={`Tentar novamente: ${title}`}>
          Tentar novamente
        </button>
      </div>
    </div>
  );
}

function MarketDetail({ kind, symbol, title, description, siteOrigin }: {
  kind: MarketWidgetKind;
  siteOrigin: string;
  symbol: string;
  title: string;
  description: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <details className="market-asset-detail" name="market-asset-details" onToggle={event => setOpen(event.currentTarget.open)}>
      <summary><span>{title}<small>{description}</small></span></summary>
      {open ? <MarketWidget key={`${kind}-${symbol}`} kind={kind} symbol={symbol} siteOrigin={siteOrigin} title={`${title} de ${symbol}`} className={`market-widget-${kind}`} /> : null}
    </details>
  );
}

export function MarketWidgets({ symbol, siteOrigin }: { symbol: string; siteOrigin: string }) {
  const ticker = symbol.split(":").at(-1) ?? symbol;
  return (
    <>
      <div className="market-quotes-grid">
        <section className="panel market-chart" aria-labelledby="market-chart-title">
          <div className="section-heading"><div>
            <h2 id="market-chart-title">Gráfico de {ticker}</h2>
            <p>Explore períodos, preço e volume no gráfico.</p>
          </div></div>
          <MarketWidget key={`chart-${symbol}`} kind="advanced-chart" symbol={symbol} siteOrigin={siteOrigin} title={`Gráfico de preços de ${symbol}`} className="market-widget-chart" />
        </section>
        <section className="panel market-overview" aria-labelledby="market-overview-title">
          <div className="section-heading"><div>
            <h2 id="market-overview-title">Panorama do mercado</h2>
            <p>Índices e ativos de referência.</p>
          </div></div>
          <MarketWidget kind="market-overview" symbol={symbol} siteOrigin={siteOrigin} title="Panorama de índices e ativos de mercado" className="market-widget-overview" />
        </section>
      </div>
      <section className="panel market-asset-information" aria-labelledby="market-asset-information-title">
        <div className="section-heading"><div>
          <h2 id="market-asset-information-title">Sobre {ticker}</h2>
          <p>Informações disponíveis no TradingView para o código consultado.</p>
        </div></div>
        <MarketWidget key={`info-${symbol}`} kind="symbol-info" symbol={symbol} siteOrigin={siteOrigin} title={`Cotação e informações de ${symbol}`} className="market-widget-info" />
        <div className="market-asset-details">
          <MarketDetail key={`profile-${symbol}`} kind="symbol-profile" symbol={symbol} siteOrigin={siteOrigin} title="Perfil do ativo" description="Empresa, setor e descrição" />
          <MarketDetail key={`financials-${symbol}`} kind="financials" symbol={symbol} siteOrigin={siteOrigin} title="Fundamentos" description="Indicadores e demonstrações disponíveis" />
          <MarketDetail key={`timeline-${symbol}`} kind="timeline" symbol={symbol} siteOrigin={siteOrigin} title="Notícias" description="Publicações relacionadas ao ativo" />
        </div>
        <p className="panel-footnote">A cobertura varia por ativo. Índices, FIIs e ETFs podem não ter perfil, fundamentos ou notícias disponíveis. <a className="text-link" href="https://br.tradingview.com/" target="_blank" rel="noopener noreferrer nofollow">Dados e gráficos por TradingView</a>.</p>
      </section>
    </>
  );
}
