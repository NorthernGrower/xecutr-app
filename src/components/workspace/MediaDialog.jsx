import { useEffect, useState } from "react";
import { Clapperboard, Image as ImageIcon, Loader2, Music2 } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import useMediaJob from "@/hooks/use-media-job";
import { mediaHealth } from "@/lib/media";

const KINDS = [
  { id: "image", label: "image", icon: ImageIcon, hint: "about half a minute on this CPU" },
  { id: "video", label: "clip", icon: Clapperboard, hint: "minutes per clip on this CPU" },
  { id: "music", label: "music", icon: Music2, hint: "about 2-3 min of CPU per 30 s of audio" },
];

// One size, picked on the evidence: 768 px is sharp in half a minute, 1024 costs
// three times that for detail this box cannot use.
const SIZES = [768];
const TRIAL_SIZES = [384, 512];

/** MusicGen renders a window at a time; a long track is the sum of its windows. */
const SECONDS = [5, 10, 20, 30, 60, 120, 240, 480];
const TRIAL_SECONDS = [5, 10, 20, 30];
const SECONDS_PER_WINDOW = 30;
const MINUTES_PER_WINDOW = 3;

const lengthLabel = (value) => (value >= 60 ? `${Math.round(value / 60)}m` : `${value}s`);

const Field = ({ label, children }) => (
  <label className="flex items-center gap-1.5 font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
    {label}
    {children}
  </label>
);

const selectClass =
  "rounded-sm border border-white/10 bg-[#0b0b0b] px-1.5 py-1 font-mono text-[10px] text-[#dfe6ee] outline-none focus:border-[#b0c4de]/50";

/**
 * Generate one image, clip or track with the models this deployment runs itself
 * (deploy/media). A clip is minutes of CPU, so the job is followed by polling
 * and the dialog stays open with its progress until the file lands.
 * A signed-out visitor gets the trial shape: no clips, short tracks, small images.
 */
export default function MediaDialog({ open, onOpenChange, onGenerated, anonymous = false }) {
  const kinds = anonymous ? KINDS.filter((k) => k.id !== "video") : KINDS;
  const sizeOptions = anonymous ? TRIAL_SIZES : SIZES;
  const secondOptions = anonymous ? TRIAL_SECONDS : SECONDS;

  const [kind, setKind] = useState("image");
  const [prompt, setPrompt] = useState("");
  // A song's words: stored, and carried on the job for a model that can sing.
  const [lyrics, setLyrics] = useState("");
  // 768 is where this server's image model is sharp and still half a minute; the
  // trial keeps to 512, which costs it nothing in quality and less in CPU.
  const [size, setSize] = useState(anonymous ? 512 : 768);
  const [steps, setSteps] = useState(2);
  const [frames, setFrames] = useState(16);
  const [seconds, setSeconds] = useState(10);
  const [health, setHealth] = useState(null);

  const { job, error, busy, run } = useMediaJob();

  useEffect(() => {
    if (!open || health) return undefined;
    let alive = true;
    mediaHealth()
      .then((next) => {
        if (alive) setHealth(next);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [open, health]);

  const submit = async (event) => {
    event.preventDefault();
    const text = prompt.trim();
    if (!text || busy) return;

    const request =
      kind === "music"
        ? { kind, prompt: text, seconds, ...(lyrics.trim() ? { lyrics: lyrics.trim() } : {}) }
        : kind === "image"
          ? { kind, prompt: text, size, steps }
          : { kind, prompt: text, size, steps: Math.max(steps, 4), frames };

    const done = await run(request);
    if (done) onGenerated?.({ ...done, kind, prompt: text });
  };

  const progress = Math.round((job?.progress || 0) * 100);
  const src = job?.dataUrl || job?.url || null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[calc(100dvh-1.5rem)] w-[calc(100vw-1.5rem)] flex-col gap-0 overflow-hidden border-white/10 bg-[#0b0b0b] sm:w-full sm:max-w-[520px]">
        <DialogHeader className="shrink-0 pr-8 pb-3">
          <DialogTitle className="font-display text-[13px] uppercase tracking-[0.16em] text-white">
            generate media
          </DialogTitle>
          <DialogDescription className="font-body text-[12px] leading-relaxed text-muted-foreground">
            Runs the open Hugging Face models installed on this server. One job at a time — an
            image takes about half a minute at 768 px, a short track about two minutes, clips take
            minutes, and a running job holds the model in RAM.{anonymous ? " The free trial has no clips, 30 s tracks and 512px images." : ""}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={submit} className="flex min-h-0 flex-1 flex-col">
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-0.5 pb-3">
            <div className="inline-flex overflow-hidden rounded-sm border border-white/10">
              {kinds.map(({ id, label, icon: Icon, hint }) => {
                const active = kind === id;
                return (
                  <button
                    key={id}
                    type="button"
                    title={hint}
                    onClick={() => setKind(id)}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 font-display text-[11px] font-semibold uppercase tracking-[0.16em] transition ${
                      active
                        ? "bg-[#e0f7ff]/[0.14] text-[#e0f7ff]"
                        : "text-muted-foreground hover:bg-white/[0.04] hover:text-white"
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5" />
                    {label}
                  </button>
                );
              })}
            </div>

            <textarea
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              rows={3}
              placeholder="a dusk coastline, long exposure, teal and amber, low horizon"
              className="w-full resize-none rounded-sm border border-white/10 bg-[#11151a] px-3 py-2.5 font-body text-[13px] leading-relaxed text-[#eef3f8] outline-none placeholder:text-[#7e8b99] focus:border-[#b0c4de]/40"
            />

            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              {kind === "music" ? (
                <>
                  <Field label="length">
                    <select
                      value={seconds}
                      onChange={(e) => setSeconds(Number(e.target.value))}
                      className={selectClass}
                    >
                      {secondOptions.map((value) => (
                        <option key={value} value={value}>
                          {lengthLabel(value)}
                        </option>
                      ))}
                    </select>
                  </Field>

                  <textarea
                    value={lyrics}
                    onChange={(e) => setLyrics(e.target.value)}
                    rows={4}
                    placeholder="[verse] … [chorus] …  optional — the words, for a model that sings"
                    className="w-full resize-none rounded-sm border border-white/10 bg-[#11151a] px-3 py-2.5 font-body text-[12px] leading-relaxed text-[#eef3f8] outline-none placeholder:text-[#7e8b99] focus:border-[#b0c4de]/40"
                  />
                </>
              ) : (
                <>
                  <Field label="size">
                    <select value={size} onChange={(e) => setSize(Number(e.target.value))} className={selectClass}>
                      {sizeOptions.map((value) => (
                        <option key={value} value={value}>
                          {value}px
                        </option>
                      ))}
                    </select>
                  </Field>

                  <Field label="steps">
                    <select value={steps} onChange={(e) => setSteps(Number(e.target.value))} className={selectClass}>
                      {(kind === "image" ? [1, 2, 3, 4] : [2, 4, 6, 8]).map((value) => (
                        <option key={value} value={value}>
                          {value}
                        </option>
                      ))}
                    </select>
                  </Field>
                </>
              )}

              {kind === "video" && (
                <Field label="frames">
                  <select value={frames} onChange={(e) => setFrames(Number(e.target.value))} className={selectClass}>
                    {[12, 16, 24, 32].map((value) => (
                      <option key={value} value={value}>
                        {value}
                      </option>
                    ))}
                  </select>
                </Field>
              )}

              {kind === "music" && (
                <span className="font-mono text-[9px] uppercase tracking-[0.14em] text-muted-foreground/70">
                  ≈ {Math.max(1, Math.round((seconds / SECONDS_PER_WINDOW) * MINUTES_PER_WINDOW))} min on this CPU
                </span>
              )}
            </div>

            {src && (
              <figure className="overflow-hidden rounded-sm border border-white/10 bg-black/30">
                {job.kind === "video" ? (
                  <video src={src} controls playsInline className="w-full" />
                ) : job.kind === "music" ? (
                  <audio src={src} controls className="w-full p-2" />
                ) : (
                  <img src={src} alt={job.prompt || "generated"} className="w-full" />
                )}
                <figcaption className="truncate px-2 py-1 font-mono text-[9px] uppercase tracking-[0.14em] text-muted-foreground">
                  saved into the project as assets/generated/{job.kind}
                </figcaption>
              </figure>
            )}

            <p className="font-mono text-[9px] uppercase tracking-[0.14em] text-muted-foreground/70">
              {health?.ok
                ? `${health.image_model} · ${health.video_model} · ${health.music_model}`
                : health?.error || "checking the media service…"}
            </p>
          </div>

          <div className="shrink-0 border-t border-white/10 pt-3">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="submit"
                disabled={busy || !prompt.trim()}
                className="inline-flex items-center gap-2 rounded-sm border border-[#e0f7ff]/35 bg-[#e0f7ff]/[0.06] px-3.5 py-1.5 font-display text-[11px] font-semibold uppercase tracking-[0.16em] text-[#e0f7ff] transition hover:border-[#e0f7ff]/70 hover:bg-[#e0f7ff]/[0.14] disabled:cursor-not-allowed disabled:border-white/10 disabled:bg-transparent disabled:text-muted-foreground"
              >
                {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                {busy ? `generating ${progress}%` : "generate"}
              </button>

              {job?.status === "queued" && !busy && (
                <span className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
                  queued
                </span>
              )}
              {!busy && job?.status === "done" && job?.seconds != null && (
                <span className="font-mono text-[10px] uppercase tracking-[0.14em] text-[#b0c4de]">
                  {job.seconds}s
                </span>
              )}
              {error && (
                <span className="font-body text-[11.5px] leading-relaxed text-red-300">{error}</span>
              )}
            </div>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
