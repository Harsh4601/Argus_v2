import { useState } from "react";
import { Login } from "./pages/Login.tsx";
import { Employees } from "./pages/Employees.tsx";
import { Timesheets } from "./pages/Timesheets.tsx";
import { Payroll } from "./pages/Payroll.tsx";
import { Payments } from "./pages/Payments.tsx";
import { Assistant } from "./pages/Assistant.tsx";

const TABS = [
  { id: "employees", label: "Employees", Component: Employees },
  { id: "timesheets", label: "Timesheets", Component: Timesheets },
  { id: "payroll", label: "Payroll", Component: Payroll },
  { id: "payments", label: "Payments", Component: Payments },
  { id: "assistant", label: "Assistant", Component: Assistant },
] as const;

type TabId = (typeof TABS)[number]["id"];

export function App() {
  const [user, setUser] = useState<string | null>(() => sessionStorage.getItem("payflow.user"));
  const [tab, setTab] = useState<TabId>("employees");

  if (!user) {
    return (
      <Login
        onLogin={(name) => {
          sessionStorage.setItem("payflow.user", name);
          setUser(name);
        }}
      />
    );
  }

  const Active = TABS.find((t) => t.id === tab)!.Component;

  return (
    <div className="shell">
      <header className="topbar">
        <span className="brand">PayFlow</span>
        <nav aria-label="Main">
          {TABS.map((t) => (
            <button
              key={t.id}
              className={t.id === tab ? "nav active" : "nav"}
              aria-current={t.id === tab ? "page" : undefined}
              onClick={() => setTab(t.id)}
            >
              {t.label}
            </button>
          ))}
        </nav>
        <span className="user" data-testid="current-user">
          {user}
        </span>
      </header>
      <main>
        <Active />
      </main>
    </div>
  );
}
