import { useEffect, useState } from "react";
import { centsToDecimalString, parseAmountToCents } from "../../../shared/money.js";

/** Amount input: edits as plain decimal text, stores integer cents. Invalid text is kept and marked, never guessed. */
export function MoneyInput({
  label,
  value,
  onChange,
  disabled,
  uncertain,
  hint,
}: {
  label: string;
  value: number | null;
  onChange: (cents: number | null) => void;
  disabled?: boolean;
  uncertain?: boolean;
  hint?: string;
}) {
  const [text, setText] = useState(value === null ? "" : centsToDecimalString(value));
  const [invalid, setInvalid] = useState(false);
  useEffect(() => {
    const parsed = parseAmountToCents(text);
    if (parsed !== value) {
      setText(value === null ? "" : centsToDecimalString(value));
      setInvalid(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);
  return (
    <label className={`field ${uncertain ? "uncertain" : ""} ${invalid ? "invalid" : ""}`}>
      <span>
        {label}
        {uncertain && <em className="unsure"> check</em>}
      </span>
      <div className="money">
        <span>R</span>
        <input
          inputMode="decimal"
          value={text}
          disabled={disabled}
          placeholder="—"
          onChange={(e) => {
            const t = e.target.value;
            setText(t);
            if (!t.trim()) {
              setInvalid(false);
              onChange(null);
              return;
            }
            const c = parseAmountToCents(t);
            setInvalid(c === null);
            if (c !== null) onChange(c);
          }}
        />
      </div>
      {invalid && <small className="error">Not a valid amount</small>}
      {hint && <small className="muted">{hint}</small>}
    </label>
  );
}

export function TextField({
  label,
  value,
  onChange,
  disabled,
  uncertain,
  type = "text",
  maxLength,
  placeholder,
  flagged,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  disabled?: boolean;
  uncertain?: boolean;
  type?: string;
  maxLength?: number;
  placeholder?: string;
  flagged?: boolean;
}) {
  return (
    <label className={`field ${uncertain ? "uncertain" : ""} ${flagged ? "flagged" : ""}`}>
      <span>
        {label}
        {uncertain && <em className="unsure"> check</em>}
      </span>
      <input type={type} value={value} disabled={disabled} maxLength={maxLength} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />
    </label>
  );
}

export function SelectField<T extends string>({
  label,
  value,
  onChange,
  options,
  disabled,
  placeholder = "Choose…",
  missing,
}: {
  label: string;
  value: T | null;
  onChange: (v: T | null) => void;
  options: Array<{ value: T; label: string }>;
  disabled?: boolean;
  placeholder?: string;
  missing?: boolean;
}) {
  return (
    <label className={`field ${missing ? "missing" : ""}`}>
      <span>{label}</span>
      <select value={value ?? ""} disabled={disabled} onChange={(e) => onChange((e.target.value || null) as T | null)}>
        <option value="">{placeholder}</option>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}

export function ImageViewer({ src, onClose }: { src: string; onClose: () => void }) {
  const [zoom, setZoom] = useState(1);
  return (
    <div className="viewer" role="dialog" aria-label="Receipt image">
      <div className="viewer-bar">
        <button onClick={() => setZoom((z) => Math.max(1, z - 0.5))}>−</button>
        <span>{Math.round(zoom * 100)}%</span>
        <button onClick={() => setZoom((z) => Math.min(4, z + 0.5))}>+</button>
        <button className="grow-right" onClick={onClose}>
          Close
        </button>
      </div>
      <div className="viewer-body">
        <img src={src} alt="Receipt" style={{ width: `${zoom * 100}%` }} />
      </div>
    </div>
  );
}
