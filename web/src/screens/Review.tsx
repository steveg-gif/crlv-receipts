import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatZAR } from "../../../shared/money.js";
import { computeChecks, evaluateSubmission } from "../../../shared/review.js";
import { DOCUMENT_TYPES, type DraftForm, type DocumentType } from "../../../shared/types.js";
import { ApiError, api, type Draft, type Me, type Options } from "../api.js";
import { go } from "../App.js";
import { ImageViewer, MoneyInput, SelectField, TextField } from "../components/fields.js";
import { statusLabel } from "../components/status.js";

const TYPE_LABELS: Record<DocumentType, string> = {
  till_slip: "Till slip / receipt",
  tax_invoice: "Tax invoice",
  invoice: "Invoice",
  pro_forma_invoice: "Pro-forma invoice",
  quote: "Quote",
  statement: "Statement",
  credit_note: "Credit note",
  other: "Other",
};

const UNCERTAIN_TO_FORM: Record<string, keyof DraftForm> = {
  document_type: "documentType",
  supplier_name: "supplierName",
  supplier_vat_number: "supplierVatNumber",
  customer_name: "customerName",
  document_date: "documentDate",
  due_date: "dueDate",
  reference: "reference",
  currency: "currency",
  printed_subtotal: "printedSubtotalCents",
  printed_vat_amount: "printedVatCents",
  printed_total: "printedTotalCents",
  handwritten_tip: "tipCents",
  handwritten_total: "handwrittenTotalCents",
};

type SaveState = "saved" | "saving" | "dirty" | "error";

export function Review({ draftId, me, onSwitchCompany }: { draftId: string; me: Me; onSwitchCompany: (id: string) => void }) {
  const company = me.activeCompany!;
  const [draft, setDraft] = useState<Draft | null>(null);
  const [form, setForm] = useState<DraftForm | null>(null);
  const [options, setOptions] = useState<Options | null>(null);
  const [loadError, setLoadError] = useState<{ message: string; companyId?: string } | null>(null);
  const [save, setSave] = useState<SaveState>("saved");
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ kind: "ok" | "warn" | "error"; text: string } | null>(null);
  const [serverBlockers, setServerBlockers] = useState<string[] | null>(null);
  const [viewer, setViewer] = useState(false);
  const replaceRef = useRef<HTMLInputElement>(null);

  const versionRef = useRef(0);
  const editCounter = useRef(0);
  const savingPromise = useRef<Promise<void> | null>(null);

  const applyDraft = useCallback((d: Draft, replaceForm: boolean) => {
    setDraft(d);
    versionRef.current = d.version;
    if (replaceForm) setForm(d.form);
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const [d, o] = await Promise.all([api.get<Draft>(`/api/drafts/${draftId}`), api.get<Options>("/api/options")]);
        applyDraft(d, true);
        setOptions(o);
      } catch (e) {
        if (e instanceof ApiError && e.body.error === "other_company") setLoadError({ message: e.message, companyId: e.body.companyId });
        else setLoadError({ message: e instanceof Error ? e.message : "Could not load this draft." });
      }
    })();
  }, [draftId, applyDraft]);

  const persist = useCallback(async () => {
    if (!form || !draft?.editable) return;
    const sentAt = editCounter.current;
    setSave("saving");
    try {
      const d = await api.put<Draft>(`/api/drafts/${draftId}`, { version: versionRef.current, form });
      // Keep anything typed while the request was in flight.
      applyDraft(d, editCounter.current === sentAt);
      setSave(editCounter.current === sentAt ? "saved" : "dirty");
    } catch (e) {
      if (e instanceof ApiError && e.body.error === "version_conflict" && e.body.draft) {
        applyDraft(e.body.draft as Draft, true);
        setMessage({ kind: "warn", text: "This draft was changed on another device. The latest version is shown." });
        setSave("saved");
      } else {
        setSave("error");
      }
    }
  }, [form, draft?.editable, draftId, applyDraft]);

  // Debounced autosave.
  useEffect(() => {
    if (save !== "dirty") return;
    const t = setTimeout(() => {
      savingPromise.current = persist();
    }, 700);
    return () => clearTimeout(t);
  }, [save, form, persist]);

  const update = (patch: Partial<DraftForm>) => {
    setForm((f) => (f ? { ...f, ...patch } : f));
    editCounter.current++;
    setSave("dirty");
    setServerBlockers(null);
  };

  const ctx = useMemo(
    () =>
      draft && options
        ? {
            company: { name: company.name, legalNames: company.legalNames, postingMode: company.postingMode },
            options,
            extraction: draft.extraction,
            duplicates: draft.duplicates,
          }
        : null,
    [draft, options, company],
  );
  const live = useMemo(() => (form && ctx ? evaluateSubmission(form, ctx) : null), [form, ctx]);
  const checks = useMemo(() => (form ? computeChecks(form) : null), [form]);

  if (loadError) {
    return (
      <div className="screen">
        <p className="error">{loadError.message}</p>
        {loadError.companyId && (
          <button className="primary" onClick={() => onSwitchCompany(loadError.companyId!)}>
            Switch company
          </button>
        )}
        <button className="link" onClick={() => go("/")}>
          Back
        </button>
      </div>
    );
  }
  if (!draft || !form || !options || !live || !checks) return <div className="center muted">Loading…</div>;

  const uncertain = new Set((draft.extraction?.uncertainFields ?? []).map((f) => UNCERTAIN_TO_FORM[f]).filter(Boolean));
  const ro = !draft.editable;
  const sub = draft.submission;
  const hasHandwritten = form.tipCents !== null || form.handwrittenTotalCents !== null;
  const ackFlags = live.flags.filter((f) => f.requiresAck);
  const infoFlags = live.flags.filter((f) => !f.requiresAck);

  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    setMessage(null);
    try {
      await fn();
    } catch (e) {
      if (e instanceof ApiError && e.body.blockers) setServerBlockers(e.body.blockers as string[]);
      setMessage({ kind: "error", text: e instanceof Error ? e.message : "Something went wrong." });
    } finally {
      setBusy(null);
    }
  };

  const submit = () =>
    run("submit", async () => {
      if (save === "dirty" || save === "error") await persist();
      if (savingPromise.current) await savingPromise.current;
      const r = await api.post<{ message: string; draft: Draft }>(`/api/drafts/${draftId}/submit`);
      applyDraft(r.draft, true);
      const st = r.draft.submission?.state;
      setMessage({ kind: st === "complete" ? "ok" : st === "create_failed" ? "error" : "warn", text: r.message });
      window.scrollTo({ top: 0, behavior: "smooth" });
    });

  const vendorOptions = options.vendors.map((v) => ({ value: v.id, label: v.name }));
  const workflowLabel = form.paymentStatus === "unpaid" ? "Supplier bill (unpaid)" : form.paymentStatus === "paid" ? "Expense (paid)" : "";

  return (
    <div className="screen review">
      <input
        ref={replaceRef}
        type="file"
        accept="image/jpeg,image/png"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (!f) return;
          void run("replace", async () => {
            if (savingPromise.current) await savingPromise.current;
            const fd = new FormData();
            fd.append("file", f, f.name || "photo.jpg");
            applyDraft(await api.post<Draft>(`/api/drafts/${draftId}/image`, fd), false);
            setMessage({ kind: "ok", text: "Photo replaced. Your typed details were kept." });
          });
        }}
      />
      {viewer && <ImageViewer src={`/api/images/${draft.image.id}`} onClose={() => setViewer(false)} />}

      <div className="review-head">
        <button className="thumb" onClick={() => setViewer(true)} aria-label="Open image">
          <img src={`/api/images/${draft.image.id}`} alt="Receipt" />
          <span>Tap to zoom</span>
        </button>
        <div className="grow">
          <span className={`status s-${draft.status}`}>{statusLabel(draft.status)}</span>
          <p className="muted small">
            {company.name} · {draft.extraction?.sourceLabel ?? "No extraction"}
          </p>
          <p className={`save save-${save}`}>
            {ro ? "Locked" : save === "saving" ? "Saving…" : save === "dirty" ? "Unsaved changes" : save === "error" ? "Not saved: check connection" : "Draft saved"}
          </p>
          {draft.editable && (
            <button className="link small" onClick={() => replaceRef.current?.click()} disabled={!!busy}>
              Replace photo
            </button>
          )}
        </div>
      </div>

      {sub && sub.state !== "pending" ? (
        <>
          <SubmissionPanel draft={draft} busy={!!busy} onRetry={submit} />
          {message && message.kind === "error" && <div className="banner error">{message.text}</div>}
        </>
      ) : (
        message && <div className={`banner ${message.kind}`}>{message.text}</div>
      )}

      {draft.status === "extraction_failed" && (
        <div className="banner warn">
          <p>{draft.extractionError}</p>
          <p className="small">Your photo is saved. Try reading it again, or type the details below.</p>
          <button className="secondary" disabled={!!busy} onClick={() => run("extract", async () => applyDraft(await api.post<Draft>(`/api/drafts/${draftId}/extract`, me.extractionMode === "demo" ? { demoFixture: "blank" } : {}), true))}>
            {busy === "extract" ? "Reading…" : "Try extraction again"}
          </button>
        </div>
      )}

      {infoFlags.length > 0 && (
        <section className="flags">
          {infoFlags.map((f, i) => (
            <div key={`${f.code}-${i}`} className={`flag ${f.severity}`}>
              {f.message}
            </div>
          ))}
        </section>
      )}

      <section className="card">
        <h3>Document</h3>
        <SelectField
          label="Document type"
          value={form.documentType}
          disabled={ro}
          options={DOCUMENT_TYPES.map((t) => ({ value: t, label: TYPE_LABELS[t] }))}
          onChange={(v) => update({ documentType: v })}
        />
        <TextField label="Supplier" value={form.supplierName} disabled={ro} uncertain={uncertain.has("supplierName")} onChange={(v) => update({ supplierName: v })} maxLength={200} />
        <TextField label="Supplier VAT number" value={form.supplierVatNumber} disabled={ro} uncertain={uncertain.has("supplierVatNumber")} onChange={(v) => update({ supplierVatNumber: v })} maxLength={30} placeholder="Only if printed" />
        <TextField
          label="Addressed to (customer)"
          value={form.customerName}
          disabled={ro}
          uncertain={uncertain.has("customerName")}
          flagged={live.flags.some((f) => f.code === "recipient_mismatch")}
          onChange={(v) => update({ customerName: v })}
          maxLength={200}
        />
        <div className="two">
          <TextField label="Date" type="date" value={form.documentDate} disabled={ro} uncertain={uncertain.has("documentDate")} onChange={(v) => update({ documentDate: v })} />
          <TextField label="Reference / invoice no." value={form.reference} disabled={ro} uncertain={uncertain.has("reference")} onChange={(v) => update({ reference: v })} maxLength={60} />
        </div>
        <TextField label="Description" value={form.description} disabled={ro} onChange={(v) => update({ description: v })} maxLength={300} />
        {draft.extraction?.handwritten.notes && (
          <p className="handwriting">
            <strong>Handwriting read:</strong> “{draft.extraction.handwritten.notes}”. Compare with the image.
          </p>
        )}
      </section>

      <section className="card">
        <h3>Amounts</h3>
        <div className="two">
          <MoneyInput label="Printed subtotal" value={form.printedSubtotalCents} disabled={ro} uncertain={uncertain.has("printedSubtotalCents")} onChange={(c) => update({ printedSubtotalCents: c })} />
          <MoneyInput label="VAT shown on document" value={form.printedVatCents} disabled={ro} uncertain={uncertain.has("printedVatCents")} onChange={(c) => update({ printedVatCents: c })} hint="As printed; not the tax sent to Books" />
        </div>
        <MoneyInput label="Printed total" value={form.printedTotalCents} disabled={ro} uncertain={uncertain.has("printedTotalCents")} onChange={(c) => update({ printedTotalCents: c })} />
        <div className="two handwritten">
          <MoneyInput label="Handwritten tip" value={form.tipCents} disabled={ro} uncertain={uncertain.has("tipCents")} onChange={(c) => update({ tipCents: c })} />
          <MoneyInput label="Handwritten total" value={form.handwrittenTotalCents} disabled={ro} uncertain={uncertain.has("handwrittenTotalCents")} onChange={(c) => update({ handwrittenTotalCents: c })} />
        </div>

        {(checks.checks.length > 0 || checks.calculated.length > 0) && (
          <ul className="checks">
            {checks.checks.map((c) => (
              <li key={c.id} className={`check ${c.status}`}>
                <span className="icon">{c.status === "ok" ? "✓" : c.status === "rounding" ? "≈" : "✗"}</span>
                <span>
                  <strong>{c.label}</strong>
                  <small>{c.expression}</small>
                </span>
              </li>
            ))}
            {checks.calculated.map((c) => (
              <li key={c.id} className="check calc">
                <span className="icon">=</span>
                <span>
                  <strong>
                    {c.label}: {formatZAR(c.cents)}
                  </strong>
                  <small>{c.expression}</small>
                </span>
              </li>
            ))}
          </ul>
        )}

        {hasHandwritten && (
          <fieldset className="choice" disabled={ro}>
            <legend>Amount to post</legend>
            <label>
              <input type="radio" checked={form.amountBasis === "printed_total"} onChange={() => update({ amountBasis: "printed_total" })} />
              Printed total only: {formatZAR(form.printedTotalCents)}
            </label>
            <label>
              <input type="radio" checked={form.amountBasis === "handwritten_total"} onChange={() => update({ amountBasis: "handwritten_total" })} />
              Bill + handwritten tip: {formatZAR(form.handwrittenTotalCents)}
            </label>
          </fieldset>
        )}

        {form.lineItems.length > 0 && (
          <details className="lines">
            <summary>{form.lineItems.length} line item(s)</summary>
            {form.lineItems.map((li, i) => (
              <div key={i} className="line">
                <span>{li.description || "—"}</span>
                <span className="muted">
                  {li.quantity || "?"} × {formatZAR(li.unitPriceCents)}
                </span>
                <span>{formatZAR(li.amountCents)}</span>
              </div>
            ))}
          </details>
        )}
      </section>

      <section className="card">
        <h3>Posting to {company.name}</h3>
        <fieldset className="segmented" disabled={ro}>
          <legend>Payment</legend>
          <button type="button" className={form.paymentStatus === "paid" ? "on" : ""} onClick={() => update({ paymentStatus: "paid" })}>
            Paid
          </button>
          <button type="button" className={form.paymentStatus === "unpaid" ? "on" : ""} onClick={() => update({ paymentStatus: "unpaid", paymentSourceId: null })}>
            Unpaid (bill)
          </button>
        </fieldset>
        {workflowLabel && <p className="muted small">Will be recorded as: {workflowLabel}</p>}

        {form.paymentStatus === "paid" && (
          <SelectField
            label="Paid with"
            value={form.paymentSourceId}
            disabled={ro}
            missing={!form.paymentSourceId}
            options={options.paymentSources.map((p) => ({ value: p.id, label: p.nickname }))}
            onChange={(v) => update({ paymentSourceId: v })}
          />
        )}
        {form.paymentStatus === "unpaid" && (
          <>
            <SelectField
              label="Vendor in Zoho"
              value={form.vendorContactId}
              disabled={ro}
              placeholder={form.supplierName ? `Match or create “${form.supplierName}”` : "Enter the supplier above"}
              options={vendorOptions}
              onChange={(v) => update({ vendorContactId: v })}
            />
            <TextField label="Due date" type="date" value={form.dueDate} disabled={ro} uncertain={uncertain.has("dueDate")} onChange={(v) => update({ dueDate: v })} />
          </>
        )}
        <SelectField
          label="Expense category"
          value={form.categoryAccountId}
          disabled={ro}
          missing={!form.categoryAccountId}
          options={options.categories.map((c) => ({ value: c.id, label: c.name }))}
          onChange={(v) => update({ categoryAccountId: v })}
        />
        <SelectField
          label="Tax treatment in Books"
          value={form.taxTreatmentId}
          disabled={ro}
          missing={!form.taxTreatmentId}
          options={options.taxTreatments.map((t) => ({ value: t.id, label: t.label }))}
          onChange={(v) => update({ taxTreatmentId: v })}
        />
        {form.amountBasis === "handwritten_total" && (form.tipCents ?? 0) > 0 && (
          <SelectField
            label="Tax treatment for the tip"
            value={form.tipTaxTreatmentId}
            disabled={ro}
            missing={!form.tipTaxTreatmentId}
            options={options.taxTreatments.map((t) => ({ value: t.id, label: t.label }))}
            onChange={(v) => update({ tipTaxTreatmentId: v })}
          />
        )}
        <TextField label="Business purpose" value={form.businessPurpose} disabled={ro} maxLength={120} placeholder="e.g. Site visit lunch with client" onChange={(v) => update({ businessPurpose: v })} />
        {options.issues.length > 0 && (
          <details className="issues">
            <summary>Setup notes for {company.name}</summary>
            <ul>
              {options.issues.map((i) => (
                <li key={i}>{i}</li>
              ))}
            </ul>
          </details>
        )}
      </section>

      {ackFlags.length > 0 && (
        <section className="card">
          <h3>Please confirm</h3>
          {ackFlags.map((f) => (
            <label key={f.code} className={`ack flag ${f.severity}`}>
              <input
                type="checkbox"
                disabled={ro}
                checked={!!form.acknowledgements[f.code]}
                onChange={(e) => update({ acknowledgements: { ...form.acknowledgements, [f.code]: e.target.checked } })}
              />
              <span>{f.message}</span>
            </label>
          ))}
        </section>
      )}

      {draft.editable && (
        <section className="submit-area">
          {live.plan && (
            <p className="plan">
              {live.plan.workflow === "bill" ? "Bill" : "Expense"} of <strong>{formatZAR(live.plan.totalCents)}</strong> to <strong>{company.name}</strong>
              {live.plan.lines.length > 1 && ` (${live.plan.lines.map((l) => `${l.label} ${formatZAR(l.amountCents)}`).join(" + ")})`}
              {company.postingMode === "demo" && " (demo only)"}
            </p>
          )}
          {(serverBlockers ?? live.blockers).length > 0 && (
            <ul className="blockers">
              {(serverBlockers ?? live.blockers).map((b) => (
                <li key={b}>{b}</li>
              ))}
            </ul>
          )}
          <button className="primary huge" disabled={!live.ready || !!busy} onClick={submit}>
            {busy === "submit" ? "Submitting…" : company.postingMode === "demo" ? "Submit (demo)" : "Submit to Zoho Books"}
          </button>
          <div className="row">
            <button className="link" onClick={() => go("/")}>
              Keep as draft
            </button>
            <button
              className="link danger"
              disabled={!!busy}
              onClick={() => {
                if (confirm("Discard this draft? The photo stays in the audit trail.")) {
                  void run("discard", async () => {
                    await api.post(`/api/drafts/${draftId}/discard`);
                    go("/");
                  });
                }
              }}
            >
              Discard
            </button>
          </div>
        </section>
      )}
    </div>
  );
}

function SubmissionPanel({ draft, busy, onRetry }: { draft: Draft; busy: boolean; onRetry: () => void }) {
  const s = draft.submission!;
  const ref = s.recordNumber ?? s.recordId;
  const demo = s.postingMode === "demo";
  if (s.state === "complete") {
    return (
      <div className={`banner ${demo ? "warn" : "ok"}`}>
        <strong>{demo ? "Demo record only: not in Zoho Books" : `Submitted to Zoho Books`}</strong>
        <p>
          {s.workflow === "bill" ? "Bill" : "Expense"} {ref} · image {s.attachmentStatus === "attached" ? "attached" : s.attachmentStatus}
        </p>
        {s.url && (
          <a href={s.url} target="_blank" rel="noreferrer">
            Open in Zoho Books
          </a>
        )}
      </div>
    );
  }
  if (s.state === "attach_failed" || s.state === "created") {
    return (
      <div className="banner warn">
        <strong>Partly done: image not attached</strong>
        <p>
          The {s.workflow} was created {demo ? "as a demo record" : "in Zoho Books"} ({ref}) but the image is not attached yet. Retrying only attaches the image; it will not create the {s.workflow} again.
        </p>
        {s.lastError && <p className="small">{s.lastError}</p>}
        <button className="primary" disabled={busy || s.inProgress} onClick={onRetry}>
          Retry attachment
        </button>
      </div>
    );
  }
  if (s.state === "create_uncertain" || s.state === "creating") {
    return (
      <div className="banner warn">
        <strong>Waiting for Zoho to confirm</strong>
        <p>We could not confirm whether Zoho created the record. Nothing will be posted twice; checking looks for the existing record first.</p>
        {s.lastError && <p className="small">{s.lastError}</p>}
        <button className="primary" disabled={busy || s.inProgress} onClick={onRetry}>
          Check again
        </button>
      </div>
    );
  }
  if (s.state === "create_failed") {
    return (
      <div className="banner error">
        <strong>Not submitted</strong>
        <p>{s.lastError ?? "Submission failed."} Nothing was created in Zoho. Your corrections are saved; fix and submit again.</p>
      </div>
    );
  }
  return null;
}
