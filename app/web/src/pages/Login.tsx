import { useState, type FormEvent } from "react";
import { api } from "../api.ts";

export function Login({ onLogin }: { onLogin: (name: string) => void }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      const res = await api<{ name: string; token: string }>("/login", { method: "POST", body: { email, password } });
      sessionStorage.setItem("payflow.token", res.token);
      onLogin(res.name);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <div className="login">
      <form onSubmit={submit} className="card">
        <h1>Sign in to PayFlow</h1>
        <label>
          Email
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
        </label>
        <label>
          Password
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
        <button type="submit" className="primary">
          Sign in
        </button>
        <p className="muted demo-accounts">
          Demo accounts (password <code>payflow-demo</code>): <code>admin@payflow.test</code> can approve payroll ·{" "}
          <code>viewer@payflow.test</code> can only read · <code>ben@payflow.test</code> is an employee who sees only his own pay.
        </p>
      </form>
    </div>
  );
}
