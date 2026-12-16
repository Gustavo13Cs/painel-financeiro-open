"use client";

import { CircleAlert } from "lucide-react";

export default function FinanceError({ reset }: { reset: () => void }) {
  return (
    <section className="panel error-panel" role="alert">
      <CircleAlert size={30} aria-hidden="true" />
      <h1>Não foi possível carregar seu painel</h1>
      <p>
        Seus valores não serão apresentados como zero quando os dados não
        puderem ser consultados.
      </p>
      <button onClick={reset}>Tentar novamente</button>
    </section>
  );
}
