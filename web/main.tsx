import { StrictMode, useEffect, useRef, useState } from "react";
import type { ChangeEvent, FormEvent } from "react";
import { createRoot } from "react-dom/client";

type Requirement = {
  id: string;
  customer_reference: string;
  currency: string;
  amount: string;
  status: "open" | "closed";
  balances: Record<"paid" | "pending_in" | "refunded" | "net" | "outstanding" | "refundable", string>;
  created_at: string;
};

type PaymentStatus = "created" | "processing" | "succeeded" | "failed";

type Payment = {
  id: string;
  requirement_id: string;
  amount: string;
  currency: string;
  status: PaymentStatus;
  created_at: string;
};

const transitions: Record<PaymentStatus, PaymentStatus[]> = {
  created: ["processing"],
  processing: ["succeeded", "failed"],
  succeeded: [],
  failed: [],
};

type Page<T> = { data: T[]; next_cursor: string | null };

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

function addUnique<T extends { id: string }>(list: T[], incoming: T[], atStart: boolean): T[] {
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

function useIdempotentForm<T>(path: string, empty: Record<string, string>, onDone: (data: T) => void) {
  const [fields, setFields] = useState(empty);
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
    const result = await request<T>(path, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": idempotencyKey },
      body: JSON.stringify(fields),
    });
    inFlight.current = false;
    setSubmitting(false);
    if (result.ok) {
      onDone(result.data);
      setFields(empty);
      setIdempotencyKey(crypto.randomUUID());
    } else {
      setProblem(result.problem);
    }
  }

  return { fields, change, idempotencyKey, submitting, problem, submit };
}

function CreateForm({ onCreated }: { onCreated: (requirement: Requirement) => void }) {
  const { fields, change, idempotencyKey, submitting, problem, submit } = useIdempotentForm<Requirement>(
    "/requirements",
    { customer_reference: "", currency: "", amount: "" },
    onCreated,
  );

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

function PaymentForm({ requirement, onCreated }: { requirement: Requirement; onCreated: (payment: Payment) => void }) {
  const { fields, change, idempotencyKey, submitting, problem, submit } = useIdempotentForm<Payment>(
    `/requirements/${requirement.id}/payments`,
    { amount: "", currency: requirement.currency },
    onCreated,
  );
  const closed = requirement.status === "closed";

  return (
    <form onSubmit={submit}>
      <fieldset disabled={submitting || closed}>
        <legend>New payment</legend>
        <label>
          Amount ({requirement.currency})
          <input name="amount" value={fields.amount} onChange={change} placeholder="150.00" inputMode="decimal" />
        </label>
        <button type="submit">{submitting ? "Paying…" : "Pay"}</button>
        {closed && <p className="key">The requirement is closed and accepts no new payments.</p>}
        <p className="key">
          Idempotency key: <code>{idempotencyKey}</code>
        </p>
      </fieldset>
      {problem && <ApiErrorView problem={problem} />}
    </form>
  );
}

function RequirementList() {
  const [items, setItems] = useState<Requirement[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [problem, setProblem] = useState<Problem | null>(null);

  async function load(cursor: string | null) {
    setLoading(true);
    setProblem(null);
    const url = cursor ? `/requirements?cursor=${encodeURIComponent(cursor)}` : "/requirements";
    const result = await request<Page<Requirement>>(url);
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
    <>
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
              <td>
                <a href={`#/requirements/${item.id}`}>{item.customer_reference}</a>
              </td>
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
    </>
  );
}

const balanceLabels: [keyof Requirement["balances"], string][] = [
  ["paid", "Paid"],
  ["pending_in", "Pending in"],
  ["refunded", "Refunded"],
  ["net", "Net"],
  ["outstanding", "Outstanding"],
  ["refundable", "Refundable"],
];

function RequirementDetail({ id }: { id: string }) {
  const [requirement, setRequirement] = useState<Requirement | null>(null);
  const [payments, setPayments] = useState<Payment[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [moving, setMoving] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [moveProblem, setMoveProblem] = useState<Problem | null>(null);

  async function loadRequirement() {
    const result = await request<Requirement>(`/requirements/${id}`);
    if (result.ok) {
      setRequirement(result.data);
    } else {
      setProblem(result.problem);
    }
  }

  async function loadPayments(cursor: string | null) {
    setLoading(true);
    const query = `requirement_id=${id}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const result = await request<Page<Payment>>(`/payments?${query}`);
    setLoading(false);
    if (!result.ok) {
      setProblem(result.problem);
      return;
    }
    setPayments((list) => (cursor ? addUnique(list, result.data.data, false) : result.data.data));
    setNextCursor(result.data.next_cursor);
  }

  useEffect(() => {
    loadRequirement();
    loadPayments(null);
  }, [id]);

  async function created(payment: Payment) {
    setPayments((list) => addUnique(list, [payment], true));
    await loadRequirement();
  }

  async function move(payment: Payment, to: PaymentStatus) {
    setMoving(true);
    setMoveProblem(null);
    const result = await request<Payment>(`/payments/${payment.id}/transitions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ to }),
    });
    const current = result.ok ? result : await request<Payment>(`/payments/${payment.id}`);
    if (!result.ok) setMoveProblem(result.problem);
    if (current.ok) setPayments((list) => list.map((item) => (item.id === payment.id ? current.data : item)));
    await loadRequirement();
    setMoving(false);
  }

  if (problem) {
    return (
      <>
        <p>
          <a href="#/">Back to requirements</a>
        </p>
        <ApiErrorView problem={problem} />
      </>
    );
  }
  if (!requirement) return <p>Loading…</p>;

  return (
    <>
      <p>
        <a href="#/">Back to requirements</a>
      </p>
      <h2>{requirement.customer_reference}</h2>
      <p>
        {requirement.amount} {requirement.currency} · <strong>{requirement.status}</strong> · <code>{requirement.id}</code>
      </p>
      <dl className="balances">
        {balanceLabels.map(([key, label]) => (
          <div key={key}>
            <dt>{label}</dt>
            <dd>
              {requirement.balances[key]} {requirement.currency}
            </dd>
          </div>
        ))}
      </dl>
      <PaymentForm key={requirement.id} requirement={requirement} onCreated={created} />
      <h3>Payments</h3>
      <table>
        <thead>
          <tr>
            <th className="amount">Amount</th>
            <th>Status</th>
            <th>Created</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>
          {payments.map((payment) => (
            <tr key={payment.id}>
              <td className="amount">
                {payment.amount} {payment.currency}
              </td>
              <td>{payment.status}</td>
              <td>{new Date(payment.created_at).toLocaleString()}</td>
              <td className="actions">
                {transitions[payment.status].map((to) => (
                  <button key={to} type="button" disabled={moving} onClick={() => move(payment, to)}>
                    Mark {to}
                  </button>
                ))}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {!loading && payments.length === 0 && <p>No payments yet.</p>}
      {moveProblem && <ApiErrorView problem={moveProblem} />}
      {(nextCursor || loading) && (
        <button type="button" onClick={() => loadPayments(nextCursor)} disabled={loading || !nextCursor}>
          {loading ? "Loading…" : "Load more"}
        </button>
      )}
    </>
  );
}

function readRequirementId(): string | null {
  return location.hash.match(/^#\/requirements\/([^/]+)$/)?.[1] ?? null;
}

function App() {
  const [requirementId, setRequirementId] = useState(readRequirementId);

  useEffect(() => {
    const onChange = () => setRequirementId(readRequirementId());
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);

  return (
    <main>
      <h1>MiniPay</h1>
      {requirementId ? <RequirementDetail key={requirementId} id={requirementId} /> : <RequirementList />}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
