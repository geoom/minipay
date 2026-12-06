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

type Refund = {
  id: string;
  requirement_id: string;
  amount: string;
  currency: string;
  status: "pending" | "completed";
  created_at: string;
  completed_at: string | null;
};

type Movement = {
  type: "payment" | "refund";
  id: string;
  amount: string;
  currency: string;
  status: string;
  at: string;
  net: string;
};

type RequirementMovements = Requirement & { movements: Movement[] };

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

function when(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function shortKey(key: string): string {
  return `${key.slice(0, 4)}…${key.slice(-4)}`;
}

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
    <>
      <header>
        <h3>Payments</h3>
        <form onSubmit={submit}>
          <input
            name="amount"
            value={fields.amount}
            onChange={change}
            placeholder={`Amount (${requirement.currency})`}
            aria-label={`Amount (${requirement.currency})`}
            inputMode="decimal"
            disabled={submitting || closed}
          />
          <button type="submit" disabled={submitting || closed}>
            {submitting ? "Paying…" : "Pay"}
          </button>
        </form>
      </header>
      <p className="hint">
        <span>{closed ? "Closed: accepts no new payments." : `${requirement.balances.outstanding} ${requirement.currency} outstanding.`}</span>
        <span title={idempotencyKey}>
          key <code>{shortKey(idempotencyKey)}</code>
        </span>
      </p>
      {problem && <ApiErrorView problem={problem} />}
    </>
  );
}

function RefundForm({ requirement, onCreated }: { requirement: Requirement; onCreated: (refund: Refund) => void }) {
  const { fields, change, idempotencyKey, submitting, problem, submit } = useIdempotentForm<Refund>(
    `/requirements/${requirement.id}/refunds`,
    { amount: "", currency: requirement.currency },
    onCreated,
  );

  return (
    <>
      <header>
        <h3>Refunds</h3>
        <form onSubmit={submit}>
          <input
            name="amount"
            value={fields.amount}
            onChange={change}
            placeholder={`Amount (${requirement.currency})`}
            aria-label={`Amount (${requirement.currency})`}
            inputMode="decimal"
            disabled={submitting}
          />
          <button type="submit" disabled={submitting}>
            {submitting ? "Refunding…" : "Refund"}
          </button>
        </form>
      </header>
      <p className="hint">
        <span>
          Up to {requirement.balances.refundable} {requirement.currency} refundable.
        </span>
        <span title={idempotencyKey}>
          key <code>{shortKey(idempotencyKey)}</code>
        </span>
      </p>
      {problem && <ApiErrorView problem={problem} />}
    </>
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
              <td>{when(item.created_at)}</td>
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
  const [requirement, setRequirement] = useState<RequirementMovements | null>(null);
  const [payments, setPayments] = useState<Payment[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [moving, setMoving] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [moveProblem, setMoveProblem] = useState<Problem | null>(null);
  const [refunds, setRefunds] = useState<Refund[]>([]);
  const [refundsCursor, setRefundsCursor] = useState<string | null>(null);
  const [refundsLoading, setRefundsLoading] = useState(true);
  const [completeProblem, setCompleteProblem] = useState<Problem | null>(null);

  async function loadRequirement() {
    const result = await request<RequirementMovements>(`/requirements/${id}/movements`);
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

  async function loadRefunds(cursor: string | null) {
    setRefundsLoading(true);
    const query = `requirement_id=${id}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const result = await request<Page<Refund>>(`/refunds?${query}`);
    setRefundsLoading(false);
    if (!result.ok) {
      setProblem(result.problem);
      return;
    }
    setRefunds((list) => (cursor ? addUnique(list, result.data.data, false) : result.data.data));
    setRefundsCursor(result.data.next_cursor);
  }

  useEffect(() => {
    loadRequirement();
    loadPayments(null);
    loadRefunds(null);
  }, [id]);

  async function refunded(refund: Refund) {
    setRefunds((list) => addUnique(list, [refund], true));
    await loadRequirement();
  }

  async function complete(refund: Refund) {
    setMoving(true);
    setCompleteProblem(null);
    const result = await request<Refund>(`/refunds/${refund.id}/transitions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ to: "completed" }),
    });
    if (result.ok) {
      setRefunds((list) => list.map((item) => (item.id === refund.id ? result.data : item)));
    } else {
      setCompleteProblem(result.problem);
      await loadRefunds(null);
    }
    await loadRequirement();
    setMoving(false);
  }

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
      <div className="head">
        <a href="#/">← Requirements</a>
        <h2>{requirement.customer_reference}</h2>
        <span className={`badge ${requirement.status}`}>{requirement.status}</span>
        <span className="meta">
          {requirement.amount} {requirement.currency}
        </span>
        <code>{requirement.id}</code>
      </div>
      <dl className="balances">
        {balanceLabels.map(([key, label]) => (
          <div key={key} className={key === "outstanding" || key === "refundable" ? "key-figure" : undefined}>
            <dt>{label}</dt>
            <dd>
              {requirement.balances[key]} <small>{requirement.currency}</small>
            </dd>
          </div>
        ))}
      </dl>
      <div className="columns">
        <section className="panel">
          <PaymentForm key={requirement.id} requirement={requirement} onCreated={created} />
          <table>
            <thead>
              <tr>
                <th className="amount">Amount ({requirement.currency})</th>
                <th>Status</th>
                <th>Created</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {payments.map((payment) => (
                <tr key={payment.id}>
                  <td className="amount">{payment.amount}</td>
                  <td>
                    <span className={`badge ${payment.status}`}>{payment.status}</span>
                  </td>
                  <td className="when">{when(payment.created_at)}</td>
                  <td className="actions">
                    {transitions[payment.status].map((to) => (
                      <button key={to} type="button" disabled={moving} onClick={() => move(payment, to)}>
                        {to}
                      </button>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {!loading && payments.length === 0 && <p className="empty">No payments yet.</p>}
          {moveProblem && <ApiErrorView problem={moveProblem} />}
          {(nextCursor || loading) && (
            <button type="button" className="more" onClick={() => loadPayments(nextCursor)} disabled={loading || !nextCursor}>
              {loading ? "Loading…" : "Load more"}
            </button>
          )}
        </section>
        <section className="panel">
          <RefundForm key={`refund-${requirement.id}`} requirement={requirement} onCreated={refunded} />
          <table>
            <thead>
              <tr>
                <th className="amount">Amount ({requirement.currency})</th>
                <th>Status</th>
                <th>Created</th>
                <th>Completed</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {refunds.map((refund) => (
                <tr key={refund.id}>
                  <td className="amount">{refund.amount}</td>
                  <td>
                    <span className={`badge ${refund.status}`}>{refund.status}</span>
                  </td>
                  <td className="when">{when(refund.created_at)}</td>
                  <td className="when">{refund.completed_at ? when(refund.completed_at) : "—"}</td>
                  <td className="actions">
                    {refund.status === "pending" && (
                      <button type="button" disabled={moving} onClick={() => complete(refund)}>
                        complete
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {!refundsLoading && refunds.length === 0 && <p className="empty">No refunds yet.</p>}
          {completeProblem && <ApiErrorView problem={completeProblem} />}
          {(refundsCursor || refundsLoading) && (
            <button
              type="button"
              className="more"
              onClick={() => loadRefunds(refundsCursor)}
              disabled={refundsLoading || !refundsCursor}
            >
              {refundsLoading ? "Loading…" : "Load more"}
            </button>
          )}
        </section>
      </div>
      <section className="panel">
        <header>
          <h3>
            Movements <span>· succeeded payments and refunds, oldest first, with running net</span>
          </h3>
        </header>
        <table>
          <thead>
            <tr>
              <th>Type</th>
              <th className="amount">Amount ({requirement.currency})</th>
              <th>Status</th>
              <th>At</th>
              <th className="amount">Net ({requirement.currency})</th>
            </tr>
          </thead>
          <tbody>
            {requirement.movements.map((movement) => (
              <tr key={movement.id}>
                <td>{movement.type}</td>
                <td className={`amount ${movement.type === "refund" ? "minus" : "plus"}`}>
                  {movement.type === "refund" ? "−" : "+"}
                  {movement.amount}
                </td>
                <td>
                  <span className={`badge ${movement.status}`}>{movement.status}</span>
                </td>
                <td className="when">{when(movement.at)}</td>
                <td className="amount">{movement.net}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {requirement.movements.length === 0 && <p className="empty">No movements yet.</p>}
      </section>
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
    <main className={requirementId ? "wide" : undefined}>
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
