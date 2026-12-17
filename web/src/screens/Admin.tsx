import { useEffect, useState } from "react";
import { ApiError, api, type Me } from "../api.js";

interface Setup {
  postingMode: "demo" | "live";
  zohoConfigured: boolean;
  connection: { status: string; organizationId: string | null; organizationName: string | null; apiDomain: string | null; lastError: string | null };
  accounts: Array<{ account_id: string; name: string; account_type: string; is_active: number }>;
  taxes: Array<{ tax_id: string; name: string; percentage: string | null }>;
  categories: Array<{ accountId: string; name: string; active: number }>;
  paymentSources: Array<{ id: string; nickname: string; kind: string; accountId: string; active: number }>;
  taxTreatments: Array<{ id: string; label: string; zohoTaxId: string | null; inclusive: number; active: number }>;
  issues: string[];
  syncedAt: string | null;
  liveBlockers: string[];
}

const EXPENSE_TYPES = ["expense", "cost_of_goods_sold", "other_expense"];
const PAYMENT_TYPES = ["bank", "credit_card", "cash", "other_current_liability", "other_current_asset", "equity", "long_term_liability"];

export function Admin({ company, onChanged }: { company: NonNullable<Me["activeCompany"]>; onChanged: () => void }) {
  const [setup, setSetup] = useState<Setup | null>(null);
  const [msg, setMsg] = useState<{ kind: string; text: string } | null>(null);
  const [orgs, setOrgs] = useState<Array<{ organization_id: string; name: string }> | null>(null);
  const [confirmName, setConfirmName] = useState("");

  const load = () => api.get<Setup>("/api/admin/setup").then(setSetup, (e) => setMsg({ kind: "error", text: e.message }));
  useEffect(() => {
    void load();
    const q = new URLSearchParams(location.hash.split("?")[1] ?? "");
    const z = q.get("zoho");
    if (z) {
      const text: Record<string, string> = {
        connected: "Zoho connected. Now sync and map accounts.",
        choose_org: "Zoho connected. Choose the organisation for this company.",
        denied: "Zoho access was not granted.",
        invalid_state: "The Zoho sign-in link expired or was not started by you. Try again.",
        failed: "Connecting to Zoho failed. Check the server setup and try again.",
        forbidden: "Only a company admin can connect Zoho.",
        invalid_response: "Zoho returned an unexpected response.",
      };
      setMsg({ kind: z === "connected" || z === "choose_org" ? "ok" : "error", text: text[z] ?? z });
    }
  }, []);

  const act = async (fn: () => Promise<unknown>, ok?: string) => {
    setMsg(null);
    try {
      const r = (await fn()) as any;
      if (r && "postingMode" in r) setSetup(r);
      else if (r?.setup) setSetup(r.setup);
      else await load();
      if (ok) setMsg({ kind: "ok", text: ok });
      onChanged();
    } catch (e) {
      const extra = e instanceof ApiError && e.body.blockers ? ` ${(e.body.blockers as string[]).join(" ")}` : "";
      setMsg({ kind: "error", text: (e instanceof Error ? e.message : "Failed.") + extra });
    }
  };

  if (!setup) return <div className="center muted">{msg?.text ?? "Loading…"}</div>;
  const acct = (types: string[]) => setup.accounts.filter((a) => types.includes(a.account_type) && a.is_active);
  const c = setup.connection;

  return (
    <div className="screen admin">
      <h2>{company.name} setup</h2>
      {msg && <div className={`banner ${msg.kind}`}>{msg.text}</div>}

      <section className="card">
        <h3>Zoho Books connection</h3>
        {!setup.zohoConfigured && <p className="flag review">The server has no Zoho OAuth settings yet. See README, section “Zoho setup”.</p>}
        <p>
          Status: <strong>{c.status.replace(/_/g, " ")}</strong>
          {c.organizationName && ` · ${c.organizationName} (${c.organizationId})`}
        </p>
        {c.apiDomain && <p className="muted small">Data centre: {c.apiDomain}</p>}
        {c.lastError && <p className="error small">{c.lastError}</p>}
        <div className="row">
          <button className="primary" disabled={!setup.zohoConfigured} onClick={() => act(async () => (location.href = (await api.post<{ url: string }>("/api/admin/zoho/connect")).url))}>
            {c.status === "not_connected" ? "Connect Zoho" : "Reconnect Zoho"}
          </button>
          {c.status !== "not_connected" && !c.organizationId && (
            <button className="secondary" onClick={() => act(async () => setOrgs(await api.get("/api/admin/zoho/organizations")))}>
              Choose organisation
            </button>
          )}
          {c.status !== "not_connected" && (
            <button className="link danger" onClick={() => confirm("Disconnect Zoho for this company? Live posting will be switched off.") && act(() => api.post("/api/admin/zoho/disconnect"))}>
              Disconnect
            </button>
          )}
        </div>
        {orgs && (
          <ul className="list">
            {orgs.map((o) => (
              <li key={o.organization_id}>
                <button className="secondary" onClick={() => act(() => api.post("/api/admin/zoho/organization", { organizationId: o.organization_id }), "Organisation selected.")}>
                  {o.name} ({o.organization_id})
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="card">
        <h3>Reference data</h3>
        <p className="muted small">
          {setup.accounts.length} accounts, {setup.taxes.length} taxes. Last sync: {setup.syncedAt ? new Date(setup.syncedAt).toLocaleString("en-ZA") : "never"}.
          {c.organizationId ? " Syncs from Zoho." : " Not connected: uses demo data."}
        </p>
        <button className="secondary" onClick={() => act(() => api.post("/api/admin/sync"), "Synced.")}>
          Sync from {c.organizationId ? "Zoho" : "demo data"}
        </button>
      </section>

      <CategoryEditor setup={setup} accounts={acct(EXPENSE_TYPES)} onSave={(list) => act(() => api.put("/api/admin/categories", list), "Categories saved.")} />
      <PaymentEditor setup={setup} accounts={acct(PAYMENT_TYPES)} onSave={(list) => act(() => api.put("/api/admin/payment-sources", list), "Payment sources saved.")} />
      <TaxEditor setup={setup} onSave={(list) => act(() => api.put("/api/admin/tax-treatments", list), "Tax treatments saved.")} />

      <section className="card">
        <h3>Posting mode</h3>
        <p>
          Currently: <strong>{setup.postingMode === "live" ? "LIVE: submissions create records in Zoho Books" : "Demo: nothing is sent to Zoho"}</strong>
        </p>
        {setup.postingMode === "demo" ? (
          <>
            {setup.liveBlockers.length > 0 ? (
              <ul className="blockers">
                {setup.liveBlockers.map((b) => (
                  <li key={b}>{b}</li>
                ))}
              </ul>
            ) : (
              <p className="muted small">Before going live, complete the README verification checklist using a test organisation or an approved test transaction.</p>
            )}
            <label className="field">
              <span>Type “{company.name}” to enable live posting</span>
              <input value={confirmName} onChange={(e) => setConfirmName(e.target.value)} />
            </label>
            <button className="primary" disabled={setup.liveBlockers.length > 0 || confirmName !== company.name} onClick={() => act(() => api.post("/api/admin/posting-mode", { mode: "live", confirm: confirmName }), "Live posting enabled.")}>
              Enable live posting
            </button>
          </>
        ) : (
          <button className="secondary" onClick={() => act(() => api.post("/api/admin/posting-mode", { mode: "demo" }), "Switched to demo mode.")}>
            Switch back to demo
          </button>
        )}
      </section>
    </div>
  );
}

function CategoryEditor({ setup, accounts, onSave }: { setup: Setup; accounts: Setup["accounts"]; onSave: (l: unknown) => void }) {
  const initial = new Map(setup.categories.map((c) => [c.accountId, c]));
  const [rows, setRows] = useState(() =>
    accounts.map((a) => ({ accountId: a.account_id, name: initial.get(a.account_id)?.name ?? a.name, active: !!initial.get(a.account_id)?.active })),
  );
  return (
    <section className="card">
      <h3>Expense categories</h3>
      <p className="muted small">Tick the Zoho accounts people may choose. Rename them to friendly labels if helpful.</p>
      {rows.length === 0 && <p className="muted">No expense accounts synced yet.</p>}
      {rows.map((r, i) => (
        <div key={r.accountId} className="row map-row">
          <input type="checkbox" checked={r.active} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, active: e.target.checked } : x)))} />
          <input className="grow" value={r.name} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
        </div>
      ))}
      <button className="secondary" onClick={() => onSave(rows.filter((r) => r.active || initial.has(r.accountId)))}>
        Save categories
      </button>
    </section>
  );
}

function PaymentEditor({ setup, accounts, onSave }: { setup: Setup; accounts: Setup["accounts"]; onSave: (l: unknown) => void }) {
  const [rows, setRows] = useState(() => setup.paymentSources.map((p) => ({ ...p, active: !!p.active })));
  const set = (i: number, patch: object) => setRows(rows.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  return (
    <section className="card">
      <h3>Payment sources</h3>
      <p className="muted small">Nicknames only, e.g. “Business debit card”. Never enter card numbers, CVVs or banking details. Map “paid personally” only to the account your accountant specifies.</p>
      {rows.map((r, i) => (
        <div key={r.id || i} className="map-block">
          <div className="row">
            <input type="checkbox" checked={r.active} onChange={(e) => set(i, { active: e.target.checked })} />
            <input className="grow" value={r.nickname} placeholder="Nickname" onChange={(e) => set(i, { nickname: e.target.value })} />
          </div>
          <div className="row">
            <select value={r.kind} onChange={(e) => set(i, { kind: e.target.value })}>
              <option value="card">Card</option>
              <option value="bank">Bank / EFT</option>
              <option value="cash">Cash</option>
              <option value="personal">Paid personally</option>
            </select>
            <select className="grow" value={r.accountId} onChange={(e) => set(i, { accountId: e.target.value })}>
              <option value="">Zoho account…</option>
              {accounts.map((a) => (
                <option key={a.account_id} value={a.account_id}>
                  {a.name} ({a.account_type})
                </option>
              ))}
            </select>
          </div>
        </div>
      ))}
      <div className="row">
        <button className="link" onClick={() => setRows([...rows, { id: "", nickname: "", kind: "card", accountId: "", active: true }])}>
          + Add payment source
        </button>
        <button className="secondary" onClick={() => onSave(rows.map(({ id, ...r }) => ({ ...(id ? { id } : {}), ...r })))}>
          Save payment sources
        </button>
      </div>
    </section>
  );
}

function TaxEditor({ setup, onSave }: { setup: Setup; onSave: (l: unknown) => void }) {
  const [rows, setRows] = useState(() => setup.taxTreatments.map((t) => ({ ...t, inclusive: !!t.inclusive, active: !!t.active })));
  const set = (i: number, patch: object) => setRows(rows.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  return (
    <section className="card">
      <h3>Tax treatments</h3>
      <p className="muted small">Configure these with your accountant. VAT printed on a receipt is not assumed claimable, and there is no default.</p>
      {rows.map((r, i) => (
        <div key={r.id || i} className="map-block">
          <div className="row">
            <input type="checkbox" checked={r.active} onChange={(e) => set(i, { active: e.target.checked })} />
            <input className="grow" value={r.label} placeholder="Label" onChange={(e) => set(i, { label: e.target.value })} />
          </div>
          <div className="row">
            <select className="grow" value={r.zohoTaxId ?? ""} onChange={(e) => set(i, { zohoTaxId: e.target.value || null })}>
              <option value="">No tax applied</option>
              {setup.taxes.map((t) => (
                <option key={t.tax_id} value={t.tax_id}>
                  {t.name}
                  {t.percentage ? ` (${t.percentage}%)` : ""}
                </option>
              ))}
            </select>
            <label className="inline">
              <input type="checkbox" checked={r.inclusive} onChange={(e) => set(i, { inclusive: e.target.checked })} /> Amounts include tax
            </label>
          </div>
        </div>
      ))}
      <div className="row">
        <button className="link" onClick={() => setRows([...rows, { id: "", label: "", zohoTaxId: null, inclusive: true, active: true }])}>
          + Add tax treatment
        </button>
        <button className="secondary" onClick={() => onSave(rows.map(({ id, ...r }) => ({ ...(id ? { id } : {}), ...r })))}>
          Save tax treatments
        </button>
      </div>
    </section>
  );
}
