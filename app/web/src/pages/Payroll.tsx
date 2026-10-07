import { useEffect, useState } from "react";
import { api, CURRENT_WEEK, money, type Employee, type PayrollRun } from "../api.ts";

export function Payroll() {
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [run, setRun] = useState<PayrollRun | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<Employee[]>("/employees").then(setEmployees);
  }, []);

  async function runPayroll() {
    setError(null);
    setBusy(true);
    try {
      setRun(await api<PayrollRun>("/payroll/preview", { method: "POST", body: { weekStart: CURRENT_WEEK } }));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function approve() {
    if (!run) return;
    setError(null);
    setBusy(true);
    try {
      setRun(await api<PayrollRun>(`/payroll/${run.id}/approve`, { method: "POST" }));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const nameOf = (id: string) => employees.find((e) => e.id === id)?.name ?? id;

  return (
    <section>
      <h2>Payroll</h2>
      <p className="muted">
        Pay period: week of <strong>{CURRENT_WEEK}</strong>
      </p>
      <button className="primary" data-testid="run-payroll" onClick={runPayroll} disabled={busy}>
        Run payroll
      </button>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}

      {run && (
        <div className="card" data-testid="payroll-run">
          <h3>
            Run {run.id}{" "}
            <span className={`badge ${run.status}`} data-testid="run-status">
              {run.status}
            </span>
          </h3>
          <table data-testid="payroll-lines">
            <thead>
              <tr>
                <th>Employee</th>
                <th>Hours</th>
                <th>Regular</th>
                <th>Overtime</th>
                <th>Gross</th>
                <th>Tax</th>
                <th>Net</th>
              </tr>
            </thead>
            <tbody>
              {run.lines.map((l) => (
                <tr key={l.employeeId}>
                  <td>{nameOf(l.employeeId)}</td>
                  <td>{l.hours}</td>
                  <td>{money(l.regularCents)}</td>
                  <td>{money(l.overtimeCents)}</td>
                  <td>{money(l.grossCents)}</td>
                  <td>{money(l.taxCents)}</td>
                  <td>{money(l.netCents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <dl className="totals">
            <dt>Total gross</dt>
            <dd data-testid="total-gross">{money(run.totals.grossCents)}</dd>
            <dt>Total tax</dt>
            <dd data-testid="total-tax">{money(run.totals.taxCents)}</dd>
            <dt>Total net</dt>
            <dd data-testid="total-net">{money(run.totals.netCents)}</dd>
          </dl>
          {run.status === "draft" && (
            <button className="primary" onClick={approve} disabled={busy}>
              Approve &amp; pay
            </button>
          )}
        </div>
      )}
    </section>
  );
}
