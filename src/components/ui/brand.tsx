import { ChartNoAxesColumnIncreasing } from "lucide-react";

export function Brand() {
  return (
    <span className="brand-lockup">
      <span className="brand-symbol" aria-hidden="true">
        <ChartNoAxesColumnIncreasing size={21} strokeWidth={2} />
      </span>
      <span className="brand-name">
        Painel<span>financeiro pessoal</span>
      </span>
    </span>
  );
}
