import { useEffect, useState } from "react";
import { formatZAR } from "../../../shared/money.js";
import { api, type HistoryItem } from "../api.js";

const STATE_LABEL: Record<string, string> = {
  complete: "Submitted",
  attach_failed: "Image not attached",
  created: "Image not attached",
  create_uncertain: "Awaiting confirmation",
  creating: "Submitting",
  create_failed: "Failed: draft kept",
  pending: "Pending",
};

export function History() {
  const [items, setItems] = useState<HistoryItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api.get<HistoryItem[]>("/api/history").then(setItems, (e) => setError(e.message));
  }, []);
  if (error) return <p className="error screen">{error}</p>;
  if (!items) return <div className="center muted">Loading…</div>;
  return (
    <div className="screen">
      <h2>Submission history</h2>
      {items.length === 0 && <p className="muted">Nothing submitted yet.</p>}
      <ul className="list">
        {items.map((h) => (
          <li key={h.draftId}>
            <a href={`#/draft/${h.draftId}`}>
              <span className="grow">
                <strong>{h.supplierName || "Receipt"}</strong>
                <small className="muted">
                  {h.documentDate} · {h.workflow} · {h.submittedBy}
                </small>
                <small className="muted">
                  {h.postingMode === "demo" ? `DEMO ${h.recordId ?? ""} (not in Zoho)` : h.recordNumber ?? h.recordId ?? "No Zoho record"}
                </small>
              </span>
              <span className="right">
                <span>{formatZAR(h.totalCents)}</span>
                <span className={`status st-${h.state}`}>{STATE_LABEL[h.state] ?? h.state}</span>
              </span>
            </a>
            {h.url && h.state === "complete" && (
              <a className="zoho-link" href={h.url} target="_blank" rel="noreferrer">
                Open in Zoho
              </a>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
