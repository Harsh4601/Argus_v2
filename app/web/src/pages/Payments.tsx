import { useEffect, useState } from "react";
import { api, money, type Employee, type Payment } from "../api.ts";

export function Payments() {
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [payments, setPayments] = useState<Payment[] | null>(null);

  useEffect(() => {
    api<Employee[]>("/employees").then(setEmployees);
    api<Payment[]>("/payments").then(setPayments);
  }, []);

  const nameOf = (id: string) => employees.find((e) => e.id === id)?.name ?? id;

  if (payments === null) return <p className="muted">Loading payments…</p>;

  const totalPaid = payments.reduce((sum, p) => sum + p.amountCents, 0);

  return (
    <section>
      <h2>Payments</h2>
      {payments.length === 0 ? (
        <p className="muted" data-testid="no-payments">
          No payments issued yet.
        </p>
      ) : (
        <table data-testid="payments-table">
          <thead>
            <tr>
              <th>Payment</th>
              <th>Run</th>
              <th>Employee</th>
              <th>Amount</th>
            </tr>
          </thead>
          <tbody>
            {payments.map((p) => (
              <tr key={p.id}>
                <td>{p.id}</td>
                <td>{p.runId}</td>
                <td>{nameOf(p.employeeId)}</td>
                <td>{money(p.amountCents)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="totals-line">
        Total paid: <strong data-testid="total-paid">{money(totalPaid)}</strong>
      </p>
    </section>
  );
}
