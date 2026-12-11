import { useState } from "react";
import { Search } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { reaInspect, reaMessage } from "@/lib/rea";

/**
 * The reverse-engineering button, always there.
 *
 * The model can ask for an inspection with a [[rea: …]] line, but a small model
 * forgets to, so this runs one on demand: name a repository, REA clones and reads
 * it on the server, and the evidence lands in the prompt for you to send.
 *
 * It opens a dialog rather than a popover: on a phone a panel anchored to the
 * prompt is clipped by the keyboard, and this needs one field and one button.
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
    <>
      <button
        type="button"
        onClick={() => {
          setError("");
          setOpen(true);
        }}
        title="REA — read how another app works, on this server"
        className="inline-flex items-center gap-1.5 rounded-sm border border-white/10 px-2 py-1 font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground transition hover:border-[#b0c4de]/40 hover:text-white"
      >
        <Search className="h-3 w-3" strokeWidth={1.8} />
        {label}
      </button>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="gap-3 border-white/10 bg-[#0b0b0b] p-5">
          <DialogHeader>
            <DialogTitle className="font-display text-[13px] font-semibold uppercase tracking-[0.16em] text-white">
              reverse-engineer
            </DialogTitle>
            <DialogDescription className="font-body text-[12.5px] leading-relaxed text-muted-foreground">
              A public repository is cloned and read on the server, then the evidence goes into your
              prompt — you decide what to ask with it. A minute or two.
            </DialogDescription>
          </DialogHeader>

          <input
            value={target}
            onChange={(e) => setTarget(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                run();
              }
            }}
            autoFocus
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="go"
            placeholder="owner/repo or a GitHub link"
            className="h-10 w-full rounded-sm border border-white/10 bg-[#111] px-3 font-mono text-[13px] text-white outline-none focus:border-[#b0c4de]/50"
          />

          {error && (
            <p className="rounded-sm border border-red-500/30 bg-red-500/[0.07] px-2.5 py-1.5 font-body text-[12px] leading-relaxed text-red-300">
              {error}
            </p>
          )}

          <div className="mt-1 flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="rounded-sm border border-white/15 px-3 py-2 font-display text-[10px] font-semibold uppercase tracking-[0.16em] text-muted-foreground transition hover:border-[#b0c4de]/50 hover:text-white"
            >
              cancel
            </button>
            <button
              type="button"
              onClick={run}
              disabled={busy || !target.trim()}
              className="inline-flex items-center gap-1.5 rounded-sm border border-[#0e7490]/50 bg-[#0e7490]/[0.12] px-4 py-2 font-display text-[10px] font-semibold uppercase tracking-[0.16em] text-[#0e7490] transition hover:bg-[#0e7490]/[0.2] disabled:opacity-50"
            >
              {busy ? "inspecting…" : "inspect"}
            </button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
