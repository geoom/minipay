import { StrictMode, useEffect, useRef, useState } from "react";
import type { ChangeEvent, FormEvent } from "react";
import { createRoot } from "react-dom/client";

type Requirement = {
  id: string;
  customer_reference: string;
  currency: string;
  amount: string;
  created_at: string;
};

type Page = { data: Requirement[]; next_cursor: string | null };

type Problem =
  | { kind: "api"; status: number; code: string; message: string; details: unknown }
  | { kind: "network"; message: string };

type Result<T> = { ok: true; data: T } | { ok: false; problem: Problem };

async function request<T>(url: string, init?: RequestInit): Promise<Result<T>> {
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch (error) {
    return { ok: false, problem: { kind: "network", message: (error as Error).message } };
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { ok: false, problem: { kind: "network", message: `Unexpected response (HTTP ${response.status})` } };
  }
  if (response.ok) return { ok: true, data: body as T };
  const { error } = body as { error: { code: string; message: string; details: unknown } };
  return { ok: false, problem: { kind: "api", status: response.status, ...error } };
}

function addUnique(list: Requirement[], incoming: Requirement[], atStart: boolean): Requirement[] {
  const known = new Set(list.map((item) => item.id));
  const fresh = incoming.filter((item) => !known.has(item.id));
  return atStart ? [...fresh, ...list] : [...list, ...fresh];
}

function ApiErrorView({ problem }: { problem: Problem }) {
  if (problem.kind === "network") {
    return <p role="alert" className="error">Network error: {problem.message}</p>;
  }
  const details = Array.isArray(problem.details) ? (problem.details as { path: string; message: string }[]) : [];
  return (
    <div role="alert" className="error">
      <p>
        <code>{problem.code}</code> (HTTP {problem.status}): {problem.message}
      </p>
      {details.length > 0 && (
        <ul>
          {details.map((detail, index) => (
            <li key={index}>
              {detail.path && <code>{detail.path}</code>} {detail.message}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const currencies = ["PEN", "USD", "EUR", "JPY", "KWD"];
const emptyFields = { customer_reference: "", currency: "", amount: "" };

function CreateForm({ onCreated }: { onCreated: (requirement: Requirement) => void }) {
  const [fields, setFields] = useState(emptyFields);
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());
  const [submitting, setSubmitting] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const inFlight = useRef(false);

  function change(event: ChangeEvent<HTMLInputElement | HTMLSelectElement>) {
    setFields({ ...fields, [event.target.name]: event.target.value });
    setIdempotencyKey(crypto.randomUUID());
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    setProblem(null);
    const result = await request<Requirement>("/requirements", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": idempotencyKey },
      body: JSON.stringify(fields),
    });
    inFlight.current = false;
    setSubmitting(false);
    if (result.ok) {
      onCreated(result.data);
      setFields(emptyFields);
      setIdempotencyKey(crypto.randomUUID());
    } else {
      setProblem(result.problem);
    }
  }

  return (
    <form onSubmit={submit}>
      <fieldset disabled={submitting}>
        <legend>New requirement</legend>
        <label>
          Customer reference
          <input name="customer_reference" value={fields.customer_reference} onChange={change} />
        </label>
        <label>
          Currency
          <select name="currency" value={fields.currency} onChange={change}>
            <option value="">Select…</option>
            {currencies.map((code) => (
              <option key={code} value={code}>
                {code}
              </option>
            ))}
          </select>
        </label>
        <label>
          Amount
          <input name="amount" value={fields.amount} onChange={change} placeholder="150.00" inputMode="decimal" />
        </label>
        <button type="submit">{submitting ? "Creating…" : "Create"}</button>
        <p className="key">
          Idempotency key: <code>{idempotencyKey}</code>
        </p>
      </fieldset>
      {problem && <ApiErrorView problem={problem} />}
    </form>
  );
}

function App() {
  const [items, setItems] = useState<Requirement[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [problem, setProblem] = useState<Problem | null>(null);

  async function load(cursor: string | null) {
    setLoading(true);
    setProblem(null);
    const url = cursor ? `/requirements?cursor=${encodeURIComponent(cursor)}` : "/requirements";
    const result = await request<Page>(url);
    setLoading(false);
    if (!result.ok) {
      setProblem(result.problem);
      return;
    }
    setItems((list) => (cursor ? addUnique(list, result.data.data, false) : result.data.data));
    setNextCursor(result.data.next_cursor);
  }

  useEffect(() => {
    load(null);
  }, []);

  return (
    <main>
      <h1>MiniPay</h1>
      <CreateForm onCreated={(requirement) => setItems((list) => addUnique(list, [requirement], true))} />
      <h2>Requirements</h2>
      <table>
        <thead>
          <tr>
            <th>Customer reference</th>
            <th className="amount">Amount</th>
            <th>Created</th>
            <th>ID</th>
          </tr>
        </thead>
        <tbody>
          {items.map((item) => (
            <tr key={item.id}>
              <td>{item.customer_reference}</td>
              <td className="amount">
                {item.amount} {item.currency}
              </td>
              <td>{new Date(item.created_at).toLocaleString()}</td>
              <td>
                <code>{item.id}</code>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {!loading && items.length === 0 && !problem && <p>No requirements yet.</p>}
      {problem && <ApiErrorView problem={problem} />}
      {(nextCursor || loading) && (
        <button type="button" onClick={() => load(nextCursor)} disabled={loading || !nextCursor}>
          {loading ? "Loading…" : "Load more"}
        </button>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
