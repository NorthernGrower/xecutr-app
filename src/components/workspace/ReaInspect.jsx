import { useState } from "react";
import { Search } from "lucide-react";
import { reaInspect, reaMessage } from "@/lib/rea";

/**
 * The reverse-engineering button, always there.
 *
 * The model can ask for an inspection with a [[rea: …]] line, but a small model
 * forgets to, so this runs one on demand: name a repository, REA clones and reads
 * it on the server, and the evidence lands in the prompt for you to send.
 */
export default function ReaInspect({ onEvidence, label = "reverse-engineer" }) {
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const run = async () => {
    const value = target.trim();
    if (!value || busy) return;
    setBusy(true);
    setError("");
    try {
      const result = await reaInspect({ data: { target: value } });
      if (!result?.ok) {
        setError(result?.error || "REA could not inspect that repository.");
        return;
      }
      onEvidence?.(reaMessage(result.target || value, result.evidence || ""));
      setOpen(false);
      setTarget("");
    } catch (err) {
      setError(String(err?.message || err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        title="REA — read how another app works, on this server"
        className={`inline-flex items-center gap-1.5 rounded-sm border px-2 py-1 font-mono text-[10px] uppercase tracking-[0.14em] transition ${
          open
            ? "border-[#0e7490]/60 bg-[#0e7490]/[0.1] text-[#0e7490]"
            : "border-white/10 text-muted-foreground hover:border-[#b0c4de]/40 hover:text-white"
        }`}
      >
        <Search className="h-3 w-3" strokeWidth={1.8} />
        {label}
      </button>

      {open && (
        <div className="absolute bottom-full left-0 z-20 mb-2 w-[290px] rounded-sm border border-white/10 bg-[#0b0b0b] p-3 shadow-lg">
          <p className="font-mono text-[9px] uppercase tracking-[0.14em] text-[#b0c4de]">
            reverse-engineer · REA
          </p>
          <input
            value={target}
            onChange={(e) => setTarget(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                run();
              }
            }}
            placeholder="owner/repo or a GitHub link"
            className="mt-2 h-8 w-full rounded-sm border border-white/10 bg-[#0c0c0c] px-2 font-mono text-[11.5px] text-white outline-none focus:border-[#b0c4de]/50"
          />
          <p className="mt-1 font-body text-[11px] leading-relaxed text-muted-foreground">
            Cloned and read on the server, a minute or two. The evidence goes into the prompt — you
            decide what to ask with it.
          </p>
          {error && <p className="mt-1 font-body text-[11px] leading-relaxed text-red-300">{error}</p>}
          <div className="mt-2 flex items-center gap-2">
            <button
              type="button"
              onClick={run}
              disabled={busy}
              className="inline-flex items-center gap-1.5 rounded-sm border border-[#0e7490]/50 bg-[#0e7490]/[0.1] px-3 py-1.5 font-display text-[10px] font-semibold uppercase tracking-[0.16em] text-[#0e7490] transition hover:bg-[#0e7490]/[0.18] disabled:opacity-50"
            >
              {busy ? "inspecting…" : "inspect"}
            </button>
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                setError("");
              }}
              className="rounded-sm border border-white/15 px-2 py-1.5 font-display text-[10px] font-semibold uppercase tracking-[0.16em] text-muted-foreground transition hover:border-[#b0c4de]/50 hover:text-white"
            >
              ×
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
