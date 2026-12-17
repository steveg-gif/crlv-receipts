import { useEffect, useRef, useState } from "react";
import { formatZAR } from "../../../shared/money.js";
import { ApiError, api, type Draft, type DraftSummary, type Me } from "../api.js";
import { go } from "../App.js";
import { statusLabel } from "../components/status.js";

const ACCEPT = "image/jpeg,image/png";

export function Home({ me }: { me: Me }) {
  const company = me.activeCompany!;
  const cameraRef = useRef<HTMLInputElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dupe, setDupe] = useState<Array<{ id: string; status: string }> | null>(null);
  const [demoFixture, setDemoFixture] = useState("blank");
  const [drafts, setDrafts] = useState<DraftSummary[] | null>(null);

  useEffect(() => {
    api.get<DraftSummary[]>("/api/drafts").then(setDrafts, () => setDrafts([]));
  }, []);
  useEffect(() => {
    if (!file) return setPreviewUrl(null);
    const u = URL.createObjectURL(file);
    setPreviewUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [file]);

  const choose = (f: File | undefined) => {
    setError(null);
    setDupe(null);
    if (!f) return;
    if (!["image/jpeg", "image/png"].includes(f.type)) {
      setError("Please use a JPEG or PNG image.");
      return;
    }
    setFile(f);
  };

  const upload = async (force = false) => {
    if (!file) return;
    setBusy(true);
    setError(null);
    const fd = new FormData();
    if (force) fd.append("force", "1");
    if (me.extractionMode === "demo") fd.append("demoFixture", demoFixture);
    fd.append("file", file, file.name || "photo.jpg");
    try {
      const d = await api.post<Draft>("/api/drafts", fd);
      go(`/draft/${d.id}`);
    } catch (e) {
      if (e instanceof ApiError && e.body.error === "duplicate_image") setDupe(e.body.drafts);
      else setError(e instanceof Error ? e.message : "Upload failed. Your photo is still here; try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="screen">
      <input ref={cameraRef} type="file" accept={ACCEPT} capture="environment" hidden onChange={(e) => { choose(e.target.files?.[0]); e.target.value = ""; }} />
      <input ref={fileRef} type="file" accept={ACCEPT} hidden onChange={(e) => { choose(e.target.files?.[0]); e.target.value = ""; }} />

      {!file ? (
        <section className="capture">
          <button className="primary huge" onClick={() => cameraRef.current?.click()}>
            📷 Take photo
          </button>
          <button className="secondary big" onClick={() => fileRef.current?.click()}>
            Upload an image
          </button>
          <p className="muted small">Capturing for <strong>{company.name}</strong>. JPEG or PNG.</p>
        </section>
      ) : (
        <section className="card">
          <h2>Check the photo</h2>
          {previewUrl && <img className="preview" src={previewUrl} alt="Receipt preview" />}
          <p className="muted small">Make sure the whole document is sharp and readable, including any handwriting.</p>
          {me.extractionMode === "demo" && (
            <label className="demo-select">
              Demo extraction (the image is not read in demo mode)
              <select value={demoFixture} onChange={(e) => setDemoFixture(e.target.value)}>
                <option value="blank">Blank form: I'll type the details</option>
                <option value="spur-slip">Sample: restaurant slip (brief sample)</option>
                <option value="pmh-invoice">Sample: supplier tax invoice (brief sample)</option>
                <option value="fail">Simulate extraction failure</option>
              </select>
            </label>
          )}
          {dupe && (
            <div className="flag review">
              <p>This exact photo was already captured for {company.name}.</p>
              <div className="row">
                <button className="secondary" onClick={() => go(`/draft/${dupe[0]!.id}`)}>
                  Open existing
                </button>
                <button className="secondary" onClick={() => upload(true)}>
                  Capture anyway
                </button>
              </div>
            </div>
          )}
          {error && <p className="error">{error}</p>}
          <div className="row">
            <button className="secondary" disabled={busy} onClick={() => cameraRef.current?.click()}>
              Retake
            </button>
            <button className="secondary" disabled={busy} onClick={() => fileRef.current?.click()}>
              Replace
            </button>
            <button className="primary grow" disabled={busy} onClick={() => upload(false)}>
              {busy ? (me.extractionMode === "claude" ? "Reading receipt…" : "Saving…") : "Use photo"}
            </button>
          </div>
          <button className="link" disabled={busy} onClick={() => setFile(null)}>
            Cancel
          </button>
        </section>
      )}

      <section>
        <h3>Drafts needing attention</h3>
        {drafts === null ? (
          <p className="muted">Loading…</p>
        ) : drafts.length === 0 ? (
          <p className="muted">None. Everything captured has been submitted.</p>
        ) : (
          <ul className="list">
            {drafts.map((d) => (
              <li key={d.id}>
                <a href={`#/draft/${d.id}`}>
                  <img src={`/api/images/${d.imageId}`} alt="" loading="lazy" />
                  <span className="grow">
                    <strong>{d.supplierName || "Untitled receipt"}</strong>
                    <small className="muted">{d.documentDate || new Date(d.createdAt).toLocaleDateString("en-ZA")}</small>
                  </span>
                  <span className="right">
                    <span>{formatZAR(d.totalCents)}</span>
                    <span className={`status s-${d.status}`}>{statusLabel(d.status)}</span>
                  </span>
                </a>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
