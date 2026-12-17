import type { Me } from "../api.js";

export function CompanyPicker({ me, onPick, onCancel }: { me: Me; onPick: (id: string) => void; onCancel?: () => void }) {
  return (
    <div className="login">
      <h1>Choose company</h1>
      <p className="muted">Receipts, categories and payment sources are kept separate for each company.</p>
      <div className="stack">
        {me.companies.map((c) => (
          <button key={c.id} className="company-choice" style={{ borderColor: c.colour }} onClick={() => onPick(c.id)}>
            <span className="dot" style={{ background: c.colour }} />
            <span>
              <strong>{c.name}</strong>
              <small className="muted">{c.postingMode === "demo" ? "Demo mode" : "Live: posts to Zoho Books"}</small>
            </span>
          </button>
        ))}
        {me.companies.length === 0 && <p className="error">Your account has no company access yet. Ask an admin.</p>}
        {onCancel && (
          <button className="link" onClick={onCancel}>
            Cancel
          </button>
        )}
      </div>
    </div>
  );
}
