import { useCallback, useEffect, useState } from "react";
import { ApiError, api, type Me } from "./api.js";
import { Login } from "./screens/Login.js";
import { CompanyPicker } from "./screens/CompanyPicker.js";
import { Home } from "./screens/Home.js";
import { Review } from "./screens/Review.js";
import { History } from "./screens/History.js";
import { Admin } from "./screens/Admin.js";

export function useHashRoute() {
  const [hash, setHash] = useState(() => location.hash.slice(1) || "/");
  useEffect(() => {
    const on = () => setHash(location.hash.slice(1) || "/");
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return hash;
}

export const go = (path: string) => {
  location.hash = path;
};

export function App() {
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [switching, setSwitching] = useState(false);
  const route = useHashRoute();

  const load = useCallback(async () => {
    try {
      setMe(await api.get<Me>("/api/me"));
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) setMe(null);
      else setMe(null);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const switchCompany = async (companyId: string) => {
    await api.post("/api/session/company", { companyId });
    setSwitching(false);
    // Clear any open draft/form state from the previous company.
    go("/");
    await load();
  };

  if (me === undefined) return <div className="center muted">Loading…</div>;
  if (me === null) return <Login onDone={load} />;
  if (!me.activeCompany || switching) {
    return <CompanyPicker me={me} onPick={switchCompany} onCancel={me.activeCompany ? () => setSwitching(false) : undefined} />;
  }

  const company = me.activeCompany;
  const [path, param] = route.split("?")[0]!.split("/").filter(Boolean);

  return (
    <div className="app" style={{ ["--company" as string]: company.colour }}>
      <header className="company-bar" aria-label="Active company">
        <button className="company-name" onClick={() => me.companies.length > 1 && setSwitching(true)} title="Active company">
          <span className="dot" />
          {company.name}
          {me.companies.length > 1 && <span className="switch">Switch</span>}
        </button>
        {company.postingMode === "demo" && <span className="badge demo">DEMO: not posting to Zoho</span>}
      </header>
      <main>
        {path === "draft" && param ? (
          <Review key={`${company.id}:${param}`} draftId={param} me={me} onSwitchCompany={switchCompany} />
        ) : path === "history" ? (
          <History key={company.id} />
        ) : path === "admin" && company.role === "admin" ? (
          <Admin key={company.id} company={company} onChanged={load} />
        ) : (
          <Home key={company.id} me={me} />
        )}
      </main>
      <nav className="tabbar">
        <a href="#/" className={!path ? "on" : ""}>Capture</a>
        <a href="#/history" className={path === "history" ? "on" : ""}>History</a>
        {company.role === "admin" && (
          <a href="#/admin" className={path === "admin" ? "on" : ""}>Setup</a>
        )}
        <button
          className="link"
          onClick={async () => {
            await api.post("/api/auth/logout");
            setMe(null);
          }}
        >
          Sign out
        </button>
      </nav>
    </div>
  );
}
