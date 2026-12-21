/**
 * ApiKeyGate — first-run onboarding.
 *
 * MYRAA ships without any API key. On launch we ask the backend whether a key
 * is configured (GET /api/config). If not, this full-screen overlay blocks the
 * app until the user pastes their own Google Gemini key, which the backend
 * validates with a live test call and stores in their per-user data folder.
 *
 * The key never touches localStorage and is never sent back to the frontend.
 */

import { useEffect, useState, type ReactNode, type FormEvent } from "react";
import { KeyRound, Loader2, ExternalLink, ShieldCheck } from "lucide-react";
import { getBackendBaseUrl } from "../../platform";

type Phase = "checking" | "needsKey" | "ready";

export function ApiKeyGate({ children }: { children: ReactNode }) {
  const [phase, setPhase] = useState<Phase>("checking");
  const [value, setValue] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const baseUrl = getBackendBaseUrl();
        const res = await fetch(`${baseUrl}/api/config`, { cache: "no-store" });
        const data = await res.json();
        if (cancelled) return;
        setPhase(data.hasApiKey ? "ready" : "needsKey");
      } catch {
        // Backend not up yet — assume onboarding needed rather than hard-fail.
        if (!cancelled) setPhase("needsKey");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const key = value.trim();
    if (!key || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const baseUrl = getBackendBaseUrl();
      const res = await fetch(`${baseUrl}/api/config/apikey`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ apiKey: key }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not save the key.");
      setValue("");
      setPhase("ready");
    } catch (err) {
      const raw = err instanceof Error ? err.message : "Something went wrong.";
      const sanitized = raw
        .replace(/AIza[0-9A-Za-z\-_]{10,}/g, "AIzaSy...[REDACTED]")
        .replace(/AQ\.[0-9A-Za-z\-_.]{10,}/g, "AQ...[REDACTED]")
        .replace(/ya29\.[0-9A-Za-z\-_.]{10,}/g, "ya29...[REDACTED]");
      setError(sanitized);
    } finally {
      setSubmitting(false);
    }
  }

  if (phase === "ready") return <>{children}</>;

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-[var(--myraa-bg-color)] text-[var(--myraa-text-primary)] p-4">
      {phase === "checking" ? (
        <div className="flex flex-col items-center gap-3 text-[var(--myraa-text-muted)]">
          <Loader2 className="h-6 w-6 animate-spin text-[var(--myraa-accent)]" strokeWidth={1.5} />
          <span className="text-sm">Starting MYRAA</span>
        </div>
      ) : (
        <form
          onSubmit={submit}
          className="relative z-10 w-[min(92vw,440px)] rounded-2xl myraa-surface-elevated p-8 text-[var(--myraa-text-primary)]"
        >
          <div className="mb-6 flex flex-col items-center text-center">
            <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-xl bg-[var(--myraa-surface-raised)] border border-[var(--myraa-border)] text-[var(--myraa-accent)]">
              <KeyRound className="h-5 w-5" strokeWidth={1.5} />
            </div>
            <h1 className="text-xl font-medium tracking-tight text-[var(--myraa-text-primary)] font-display">
              Connect your Gemini key
            </h1>
            <p className="mt-2 text-sm leading-relaxed text-[var(--myraa-text-secondary)]">
              MYRAA runs on your own Google Gemini API key. It stays on this computer and is never shared.
            </p>
          </div>

          <label className="mb-1.5 block text-xs font-medium text-[var(--myraa-text-secondary)]">
            Gemini API or Auth key
          </label>
          <input
            type="password"
            autoFocus
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder="AIza… or AQ.…"
            spellCheck={false}
            className="w-full h-10 rounded-lg border border-[var(--myraa-border)] bg-[var(--myraa-surface-raised)] px-3.5 text-sm font-mono text-[var(--myraa-text-primary)] placeholder:text-[var(--myraa-text-muted)] outline-none transition-colors duration-150 focus:border-[var(--myraa-accent)]"
          />

          {error && (
            <p className="mt-3 rounded-lg bg-[var(--myraa-negative)]/10 border border-[var(--myraa-negative)]/25 px-3 py-2 text-xs text-[var(--myraa-negative)]">
              {error}
            </p>
          )}

          <button
            type="submit"
            disabled={submitting || !value.trim()}
            className="mt-5 flex h-10 w-full items-center justify-center gap-2 rounded-lg bg-[#0369A1] text-white dark:bg-[#EEF0F5] dark:text-[#111317] px-4 text-sm font-medium transition-opacity duration-150 hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
          >
            {submitting ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.5} /> Verifying
              </>
            ) : (
              <>Continue</>
            )}
          </button>

          <div className="mt-5 flex items-center justify-between text-xs text-[var(--myraa-text-muted)]">
            <span className="inline-flex items-center gap-1.5">
              <ShieldCheck className="h-4 w-4 text-[var(--myraa-positive)]" strokeWidth={1.5} /> Stored locally only
            </span>
            <a
              href="https://aistudio.google.com/app/apikey"
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-[var(--myraa-accent)] font-medium hover:underline"
            >
              Get a free key <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.5} />
            </a>
          </div>
        </form>
      )}
    </div>
  );
}
