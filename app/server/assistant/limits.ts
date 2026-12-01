// Spend and abuse controls for a publicly deployed assistant. A demo link to a live model
// is a link to the owner's API credit, so: a daily dollar cap across all chats, and a
// per-client rate limit. Both are in-memory (one server process), which suits the demo.

interface Limits {
  /** Dollars the assistant may spend per UTC day, across every user. */
  dailyUsd: number;
  /** Chat requests allowed per client within the window. */
  perClient: number;
  windowMs: number;
}

export function limitsFromEnv(env: NodeJS.ProcessEnv = process.env): Limits {
  return {
    dailyUsd: Number(env.ASSISTANT_DAILY_USD ?? 5),
    perClient: Number(env.ASSISTANT_RATE_LIMIT ?? 20),
    windowMs: Number(env.ASSISTANT_RATE_WINDOW_MS ?? 10 * 60_000),
  };
}

export class SpendGuard {
  private day = "";
  private spent = 0;
  private hits = new Map<string, number[]>();

  constructor(
    private limits: Limits,
    private now: () => number = Date.now,
  ) {}

  /** Why this request may not run, or null if it may. */
  check(client: string): { status: number; error: string } | null {
    this.rollDay();
    if (this.spent >= this.limits.dailyUsd) {
      return { status: 429, error: `The assistant's daily budget ($${this.limits.dailyUsd.toFixed(2)}) is used up. It resets at midnight UTC.` };
    }
    const t = this.now();
    const recent = (this.hits.get(client) ?? []).filter((h) => t - h < this.limits.windowMs);
    if (recent.length >= this.limits.perClient) {
      return { status: 429, error: `Too many questions: ${this.limits.perClient} per ${Math.round(this.limits.windowMs / 60_000)} minutes. Try again shortly.` };
    }
    recent.push(t);
    this.hits.set(client, recent);
    return null;
  }

  record(costUsd: number) {
    this.rollDay();
    this.spent += costUsd;
  }

  get spentToday() {
    this.rollDay();
    return this.spent;
  }

  private rollDay() {
    const day = new Date(this.now()).toISOString().slice(0, 10);
    if (day !== this.day) {
      this.day = day;
      this.spent = 0;
      this.hits.clear();
    }
  }
}
