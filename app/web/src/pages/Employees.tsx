import { useEffect, useState, type FormEvent } from "react";
import { api, money, type Employee } from "../api.ts";

export function Employees() {
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState("");
  const [rate, setRate] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    api<Employee[]>("/employees").then(setEmployees);
  }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    try {
      const hourlyRateCents = Math.round(parseFloat(rate) * 100);
      const created = await api<Employee>("/employees", {
        method: "POST",
        body: { name, email, role, hourlyRateCents },
      });
      setEmployees((list) => [...list, created]);
      setNotice(`Added ${created.name}`);
      setName("");
      setEmail("");
      setRole("");
      setRate("");
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <section>
      <h2>Employees</h2>
      <table data-testid="employees-table">
        <thead>
          <tr>
            <th>Name</th>
            <th>Email</th>
            <th>Role</th>
            <th>Hourly rate</th>
          </tr>
        </thead>
        <tbody>
          {employees.map((e) => (
            <tr key={e.id}>
              <td>{e.name}</td>
              <td>{e.email}</td>
              <td>{e.role}</td>
              <td>{money(e.hourlyRateCents)}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <form onSubmit={submit} className="card inline-form" aria-label="Add employee">
        <h3>Add employee</h3>
        <label>
          Full name
          <input value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label>
          Work email
          <input value={email} onChange={(e) => setEmail(e.target.value)} />
        </label>
        <label>
          Role
          <input value={role} onChange={(e) => setRole(e.target.value)} />
        </label>
        <label>
          Hourly rate
          <input inputMode="decimal" value={rate} onChange={(e) => setRate(e.target.value)} />
        </label>
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
        {notice && (
          <p role="status" className="notice">
            {notice}
          </p>
        )}
        <button type="submit" className="primary">
          Add employee
        </button>
      </form>
    </section>
  );
}
