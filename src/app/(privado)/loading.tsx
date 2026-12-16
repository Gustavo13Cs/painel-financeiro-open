export default function Loading() {
  return (
    <div role="status" className="loading">
      <p className="loading-label">Carregando seu orçamento…</p>
      <div aria-hidden="true">
        <div className="skeleton-heading" />
        <div className="skeleton-grid">
          <div className="skeleton-block" />
          <div className="skeleton-block" />
          <div className="skeleton-block" />
        </div>
        <div className="skeleton-content" />
      </div>
    </div>
  );
}
