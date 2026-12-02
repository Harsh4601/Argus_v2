import { useEffect, useRef, useState, type FormEvent } from "react";
import { api } from "../api.ts";
import { Markdown } from "../Markdown.tsx";

interface ToolCall {
  name: string;
  input: unknown;
  ok: boolean;
  error?: string;
}

interface ChatResponse {
  conversationId: string;
  answer: string;
  stopReason: string;
  toolCalls: ToolCall[];
  usage: { provider: string; model: string; turns: number; costUsd: number; latencyMs: number; fallback: boolean };
}

interface Message {
  role: "user" | "assistant";
  text: string;
  meta?: ChatResponse;
}

const SUGGESTIONS = ["Why is Asha's net pay what it is?", "Who worked overtime this week?", "Approve this week's payroll"];

export function Assistant() {
  const [info, setInfo] = useState<{ provider: string; model: string } | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [conversationId, setConversationId] = useState<string | undefined>();
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const end = useRef<HTMLDivElement>(null);

  useEffect(() => {
    api<{ provider: string; model: string }>("/assistant/info").then(setInfo);
  }, []);
  useEffect(() => {
    end.current?.scrollIntoView({ block: "nearest" });
  }, [messages]);

  async function send(text: string) {
    const message = text.trim();
    if (!message || busy) return;
    setError(null);
    setBusy(true);
    setDraft("");
    setMessages((m) => [...m, { role: "user", text: message }]);
    try {
      const res = await api<ChatResponse>("/assistant/chat", { method: "POST", body: { message, conversationId } });
      setConversationId(res.conversationId);
      setMessages((m) => [...m, { role: "assistant", text: res.answer, meta: res }]);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    send(draft);
  }

  return (
    <section className="assistant">
      <h2>Assistant</h2>
      <p className="muted" data-testid="assistant-model">
        Ask about employees, hours and pay. Answers come from PayFlow's payroll engine through tools; the model never does the math.
        {info && (
          <>
            {" "}
            Model: <strong>{info.model}</strong>
          </>
        )}
      </p>

      <ol className="chat" data-testid="assistant-messages" aria-live="polite">
        {messages.map((m, i) => (
          <li key={i} className={`bubble ${m.role}`} data-role={m.role}>
            {m.role === "assistant" ? (
              <div className="bubble-text md">
                <Markdown text={m.text} />
              </div>
            ) : (
              <div className="bubble-text">{m.text}</div>
            )}
            {m.meta && <Trace meta={m.meta} />}
          </li>
        ))}
        {busy && (
          <li className="bubble assistant pending" role="status">
            Thinking…
          </li>
        )}
      </ol>
      <div ref={end} />

      {messages.length === 0 && (
        <div className="suggestions">
          {SUGGESTIONS.map((s) => (
            <button key={s} type="button" className="chip" onClick={() => send(s)} disabled={busy}>
              {s}
            </button>
          ))}
        </div>
      )}

      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}

      <form className="composer" onSubmit={submit}>
        <label className="sr-only" htmlFor="assistant-input">
          Ask PayFlow
        </label>
        <input
          id="assistant-input"
          data-testid="assistant-input"
          placeholder="Ask PayFlow…"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          maxLength={2000}
          autoComplete="off"
        />
        <button type="submit" className="primary" disabled={busy || !draft.trim()}>
          Send
        </button>
      </form>
    </section>
  );
}

function Trace({ meta }: { meta: ChatResponse }) {
  const u = meta.usage;
  const summary = [
    `${meta.toolCalls.length} tool call${meta.toolCalls.length === 1 ? "" : "s"}`,
    `$${u.costUsd.toFixed(4)}`,
    `${(u.latencyMs / 1000).toFixed(1)}s`,
    u.fallback ? "fallback model" : "",
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <details className="trace" data-testid="assistant-trace">
      <summary>{summary}</summary>
      <ul>
        {meta.toolCalls.map((c, i) => (
          <li key={i} className={c.ok ? "ok" : "failed"}>
            <code>
              {c.name}({JSON.stringify(c.input)})
            </code>{" "}
            {c.ok ? "✓" : `✗ ${c.error}`}
          </li>
        ))}
        <li className="muted">
          {u.model} · {u.turns} turn{u.turns === 1 ? "" : "s"}
        </li>
      </ul>
    </details>
  );
}
