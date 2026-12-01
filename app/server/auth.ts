// Demo users and what each may do. Tokens are fixed strings: this is a testbed, not real auth.
// Permissions are enforced in the tool layer, so the assistant can't exceed them even if
// the model tries to.

export type Permission = "payroll:read" | "payroll:approve" | "self:read";

export interface Actor {
  userId: string;
  name: string;
  role: "admin" | "viewer" | "employee";
  /** Set for employee logins: the only employee record they may see. */
  employeeId?: string;
  permissions: Permission[];
}

const PASSWORD = "payflow-demo";

const USERS: { email: string; token: string; actor: Actor }[] = [
  {
    email: "admin@payflow.test",
    token: "demo-token",
    actor: { userId: "u_admin", name: "Payroll Admin", role: "admin", permissions: ["payroll:read", "payroll:approve"] },
  },
  {
    email: "viewer@payflow.test",
    token: "viewer-token",
    actor: { userId: "u_viewer", name: "Finance Viewer", role: "viewer", permissions: ["payroll:read"] },
  },
  {
    email: "ben@payflow.test",
    token: "employee-token-emp_2",
    actor: { userId: "u_ben", name: "Ben Carter", role: "employee", employeeId: "emp_2", permissions: ["self:read"] },
  },
];

export function authenticate(email: unknown, password: unknown) {
  const user = USERS.find((u) => u.email === email);
  return user && password === PASSWORD ? { token: user.token, ...user.actor } : null;
}

export function actorForToken(header: string | undefined): Actor | null {
  const token = header?.replace(/^Bearer\s+/i, "");
  return USERS.find((u) => u.token === token)?.actor ?? null;
}

export function actorByUserId(userId: string): Actor | null {
  return USERS.find((u) => u.actor.userId === userId)?.actor ?? null;
}

export const can = (actor: Actor, p: Permission) => actor.permissions.includes(p);
