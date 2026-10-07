import { useEffect, useState, type FormEvent } from "react";
import { api, CURRENT_WEEK, type Employee, type Timesheet } from "../api.ts";

export function Timesheets() {
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [timesheets, setTimesheets] = useState<Timesheet[]>([]);
  const [employeeId, setEmployeeId] = useState("");
  const [hours, setHours] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function load() {
    const [emps, ts] = await Promise.all([
      api<Employee[]>("/employees"),
      api<Timesheet[]>(`/timesheets?weekStart=${CURRENT_WEEK}`),
    ]);
    setEmployees(emps);
    setTimesheets(ts);
  }

  useEffect(() => {
    load();
  }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    try {
      await api<Timesheet>("/timesheets", {
        method: "POST",
        body: { employeeId, weekStart: CURRENT_WEEK, hours: Number(hours) },
      });
      setNotice("Timesheet saved");
      setHours("");
      await load();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  const nameOf = (id: string) => employees.find((e) => e.id === id)?.name ?? id;

  return (
    <section>
      <h2>Timesheets</h2>
      <p className="muted">
        Week of <strong data-testid="week-start">{CURRENT_WEEK}</strong>
      </p>
      <table data-testid="timesheets-table">
        <thead>
          <tr>
            <th>Employee</th>
            <th>Hours</th>
          </tr>
        </thead>
        <tbody>
          {timesheets.map((t) => (
            <tr key={t.id}>
              <td>{nameOf(t.employeeId)}</td>
              <td>{t.hours}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <form onSubmit={submit} className="card inline-form" aria-label="Log hours">
        <h3>Log hours</h3>
        <label>
          Employee
          <select value={employeeId} onChange={(e) => setEmployeeId(e.target.value)}>
            <option value="">Select…</option>
            {employees.map((e) => (
              <option key={e.id} value={e.id}>
                {e.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Hours worked
          <input inputMode="decimal" value={hours} onChange={(e) => setHours(e.target.value)} />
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
          Save timesheet
        </button>
      </form>
    </section>
  );
}
