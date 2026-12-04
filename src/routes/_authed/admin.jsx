import { createFileRoute, redirect, Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { Activity, Check, Copy, Cpu, KeyRound, Rocket, Shield, Users } from "lucide-react";
import WorkspaceHeader from "@/components/workspace/WorkspaceHeader";
import Panel from "@/components/workspace/Panel";
import { authQuery } from "@/lib/AuthContext";
import { adminTrialUsage } from "@/lib/admin";
import { BUILD } from "@/lib/build";
import { CONTEXT_TOKENS } from "@/lib/context";
import { PUBLISH } from "@/lib/publish";
import { mergeCatalog, mergeRouting } from "@/lib/catalog";
import { SITE_KEYS, SITE_KEY_NOTES } from "@/lib/server-keys";
import { SHARE } from "@/lib/share";
import { revealShareToken } from "@/lib/share-token";
import { xecutrCatalog, xecutrHealth } from "@/lib/chat";

export const Route = createFileRoute("/_authed/admin")({
  ssr: false,
  // The _authed layout already required a signed-in visitor; here only admins pass.
  beforeLoad: async ({ context }) => {
    const { user } = await context.queryClient.ensureQueryData(authQuery);
    if (user?.role !== "admin") throw redirect({ to: "/projects" });
  },
  head: () => ({ meta: [{ title: "admin — xecutr" }] }),
  component: AdminPage,
});

function Card({ icon: Icon, title, children }) {
  return (
    <Panel glow className="overflow-hidden">
      <div className="flex items-center gap-2 border-b border-white/[0.07] px-4 py-2.5">
        <Icon className="h-3.5 w-3.5 text-[#b0c4de]" strokeWidth={1.6} />
        <span className="label-mono">{title}</span>
      </div>
      <div className="px-4 py-4">{children}</div>
    </Panel>
  );
}

function AdminPage() {
  const user = Route.useRouteContext().user;
  const [health, setHealth] = useState(null);
  const [usage, setUsage] = useState(null);
  const [usageError, setUsageError] = useState(null);
  // What the gateway says decides a route — null until it has answered.
  const [routing, setRouting] = useState(null);
  // The guest's token is a secret: it is only fetched when asked for, and it is
  // forgotten when the page is reloaded rather than kept in this browser.
  const [shareToken, setShareToken] = useState(null);
  const [revealBusy, setRevealBusy] = useState(false);
  // Every provider the gateway can reach right now, in the order the chain
  // tries them — undefined while reading, empty when nothing answered.
  const [chain, setChain] = useState(undefined);
  const [copied, setCopied] = useState("");

  useEffect(() => {
    xecutrHealth().then(setHealth).catch(() => setHealth({ ok: false }));
    xecutrCatalog({})
      .then((catalog) => {
        setRouting(mergeRouting(catalog));
        setChain(mergeCatalog(catalog));
      })
      .catch(() => {
        setRouting(null);
        setChain([]);
      });
    adminTrialUsage()
      .then(setUsage)
      .catch((err) => setUsageError(err?.message || "Could not load usage."));
  }, []);

  const copy = async (text, id) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(id);
      setTimeout(() => setCopied(""), 2000);
    } catch {
      /* clipboard blocked — the command is on screen to select by hand */
    }
  };

  return (
    <div className="min-h-[100dvh] bg-background">
      <WorkspaceHeader />
      <main className="mx-auto w-full max-w-3xl px-4 pb-14 pt-8 sm:px-6">
        <p className="label-mono">restricted area</p>
        <h1 className="mt-2 font-display text-[24px] font-bold uppercase tracking-[0.04em] text-white">
          admin
        </h1>

        <div className="mt-6 space-y-4">
          <Card icon={Shield} title="identity">
            <div className="grid gap-2 font-body text-[13px] text-[#eef3f8]">
              <p>
                <span className="text-muted-foreground">Name:</span> {user?.full_name || "—"}
              </p>
              <p>
                <span className="text-muted-foreground">Email:</span> {user?.email || "—"}
              </p>
              <p>
                <span className="text-muted-foreground">Platform role:</span>{" "}
                <span className="font-mono text-[12px] uppercase text-[#e0f7ff]">{user?.role}</span>
              </p>
              <p className="mt-1 text-[12px] leading-relaxed text-muted-foreground">
                Roles are managed in the Base44 builder's Members area — whoever is marked
                "admin" there sees this page.
              </p>
            </div>
          </Card>

          <Card icon={Rocket} title="live base44 site">
            <div className="space-y-3 font-body text-[13px] leading-relaxed text-[#eef3f8]">
              <p className="text-muted-foreground">{PUBLISH.intro}</p>

              <ol className="list-decimal space-y-1.5 pl-5">
                {PUBLISH.steps.map((step) => (
                  <li key={step}>{step}</li>
                ))}
              </ol>

              <div>
                <p className="font-mono text-[9px] uppercase tracking-[0.14em] text-muted-foreground">
                  {PUBLISH.commandNote}
                </p>
                <div className="mt-1.5 flex items-center gap-2">
                  <code className="min-w-0 flex-1 truncate rounded-sm border border-white/10 bg-black/40 px-2 py-1.5 font-mono text-[11px] text-[#dfe6ee]">
                    {PUBLISH.command}
                  </code>
                  <button
                    type="button"
                    onClick={() => copy(PUBLISH.command, "publish")}
                    className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-sm border border-[#e0f7ff]/30 bg-[#e0f7ff]/[0.05] px-2.5 font-display text-[10px] font-semibold uppercase tracking-[0.14em] text-[#e0f7ff] transition hover:bg-[#e0f7ff]/[0.14]"
                  >
                    {copied === "publish" ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                    {copied === "publish" ? "copied" : "copy"}
                  </button>
                </div>
              </div>

              <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-[#b0c4de]">
                app build · {BUILD}
              </p>

              <div>
                <p className="font-mono text-[9px] uppercase tracking-[0.14em] text-muted-foreground">
                  once it has caught up
                </p>
                <ul className="mt-1 list-disc space-y-1 pl-5 text-[12.5px]">
                  {PUBLISH.after.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </div>

              <p className="text-[12px] leading-relaxed text-muted-foreground">{PUBLISH.vpsNote}</p>
            </div>
          </Card>

          <Card icon={KeyRound} title="provider keys (site-wide)">
            <div className="space-y-3 font-body text-[13px] leading-relaxed text-[#eef3f8]">
              <p className="text-muted-foreground">
                A server-side key serves every visitor. Each member's own key under Connections is
                still used first for that member's turns; a shared key covers everyone else.
              </p>

              {SITE_KEYS.map((key) => (
                <div key={key.id} className="space-y-2 border-t border-white/10 pt-3 first:border-0 first:pt-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-[#b0c4de]">
                      {key.provider} · {key.environmentVariable}
                    </p>
                    <a
                      href={key.signupUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="ml-auto font-mono text-[9px] uppercase tracking-[0.14em] text-[#0e7490] underline-offset-2 hover:underline"
                    >
                      get a key →
                    </a>
                  </div>

                  <div className="flex items-start gap-2">
                    <code className="max-h-24 min-w-0 flex-1 overflow-auto break-all rounded-sm border border-white/10 bg-black/40 px-2 py-1.5 font-mono text-[10px] leading-relaxed text-[#dfe6ee]">
                      {key.command}
                    </code>
                    <button
                      type="button"
                      onClick={() => copy(key.command, key.id)}
                      className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-sm border border-[#e0f7ff]/30 bg-[#e0f7ff]/[0.05] px-2.5 font-display text-[10px] font-semibold uppercase tracking-[0.14em] text-[#e0f7ff] transition hover:bg-[#e0f7ff]/[0.14]"
                    >
                      {copied === key.id ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                      {copied === key.id ? "copied" : "copy"}
                    </button>
                  </div>

                  <p className="text-[12px] leading-relaxed text-muted-foreground">{key.note}</p>
                </div>
              ))}

              <p className="font-mono text-[9px] uppercase tracking-[0.14em] text-muted-foreground">
                replace the placeholder with the key · check it with {SITE_KEYS[0].check}
              </p>

              <ul className="list-disc space-y-1 pl-5 text-[12.5px] leading-relaxed">
                {SITE_KEY_NOTES.map((note) => (
                  <li key={note}>{note}</li>
                ))}
              </ul>
            </div>
          </Card>

          <Card icon={Users} title="sharing · a guest's agent">
            <div className="space-y-3 font-body text-[13px] leading-relaxed text-[#eef3f8]">
              <p className="text-muted-foreground">
                A second MCP scope on the same endpoint: a guest's token reads the price data and
                writes in its own space on the server — and never reaches a shell. The owner's token
                still gets the shell, and none of this changes the app's own turns.
              </p>

              <div className="flex items-center gap-2">
                <code className="min-w-0 flex-1 truncate rounded-sm border border-white/10 bg-black/40 px-2 py-1.5 font-mono text-[11px] text-[#dfe6ee]">
                  {SHARE.endpoint}
                </code>
                <button
                  type="button"
                  onClick={() => copy(SHARE.endpoint, "share-endpoint")}
                  className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-sm border border-[#e0f7ff]/30 bg-[#e0f7ff]/[0.05] px-2.5 font-display text-[10px] font-semibold uppercase tracking-[0.14em] text-[#e0f7ff] transition hover:bg-[#e0f7ff]/[0.14]"
                >
                  {copied === "share-endpoint" ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                  {copied === "share-endpoint" ? "copied" : "copy"}
                </button>
              </div>

              <ul className="list-disc space-y-1 pl-5 text-[12.5px]">
                {SHARE.tools.map((tool) => (
                  <li key={tool}>{tool}</li>
                ))}
              </ul>

              <p className="text-muted-foreground">
                Its writes stop at <span className="font-mono text-[11.5px]">{SHARE.space}</span>, and
                its token is in <span className="font-mono text-[11.5px]">{SHARE.tokenFile}</span> on
                the server — read it there and hand it over; it never travels through this app.
              </p>

              <div>
                <p className="font-mono text-[9px] uppercase tracking-[0.14em] text-muted-foreground">
                  read the guest token on the server
                </p>
                <div className="mt-1.5 flex items-center gap-2">
                  <code className="min-w-0 flex-1 truncate rounded-sm border border-white/10 bg-black/40 px-2 py-1.5 font-mono text-[11px] text-[#dfe6ee]">
                    {SHARE.tokenCommand}
                  </code>
                  <button
                    type="button"
                    onClick={() => copy(SHARE.tokenCommand, "share-token")}
                    className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-sm border border-[#e0f7ff]/30 bg-[#e0f7ff]/[0.05] px-2.5 font-display text-[10px] font-semibold uppercase tracking-[0.14em] text-[#e0f7ff] transition hover:bg-[#e0f7ff]/[0.14]"
                  >
                    {copied === "share-token" ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                    {copied === "share-token" ? "copied" : "copy"}
                  </button>
                </div>
              </div>

              <div>
                <p className="font-mono text-[9px] uppercase tracking-[0.14em] text-muted-foreground">
                  the guest&apos;s token
                </p>
                {shareToken?.ok ? (
                  <div className="mt-1.5 flex items-start gap-2">
                    <code className="min-w-0 flex-1 break-all rounded-sm border border-white/10 bg-black/40 px-2 py-1.5 font-mono text-[11px] leading-relaxed text-[#dfe6ee]">
                      {shareToken.token}
                    </code>
                    <button
                      type="button"
                      onClick={() => copy(shareToken.token, "share-token")}
                      className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-sm border border-[#e0f7ff]/30 bg-[#e0f7ff]/[0.05] px-2.5 font-display text-[10px] font-semibold uppercase tracking-[0.14em] text-[#e0f7ff] transition hover:bg-[#e0f7ff]/[0.14]"
                    >
                      {copied === "share-token" ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                      {copied === "share-token" ? "copied" : "copy"}
                    </button>
                  </div>
                ) : shareToken ? (
                  <p className="mt-1 font-body text-[12.5px] leading-relaxed text-red-300">{shareToken.error}</p>
                ) : (
                  <p className="mt-1 font-body text-[12px] leading-relaxed text-muted-foreground">
                    A secret: it is only read when you ask, from the server, and this browser then
                    holds it — nothing in the app carries it.
                  </p>
                )}
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={async () => {
                      if (shareToken) {
                        setShareToken(null);
                        return;
                      }
                      setRevealBusy(true);
                      try {
                        const result = await revealShareToken();
                        setShareToken(
                          result?.ok ? result : { ok: false, error: result?.error || "The gateway did not answer." },
                        );
                      } catch (err) {
                        setShareToken({ ok: false, error: String(err?.message || err) });
                      } finally {
                        setRevealBusy(false);
                      }
                    }}
                    className="inline-flex items-center gap-1.5 rounded-sm border border-[#e0f7ff]/35 bg-[#e0f7ff]/[0.06] px-3 py-1.5 font-display text-[10px] font-semibold uppercase tracking-[0.16em] text-[#e0f7ff] transition hover:bg-[#e0f7ff]/[0.14]"
                  >
                    {revealBusy ? "reading…" : shareToken ? "hide it" : "show the token"}
                  </button>
                  <span className="font-body text-[11px] leading-relaxed text-muted-foreground">
                    give it to him, then reload this page — it is not kept
                  </span>
                </div>
              </div>

              <ol className="list-decimal space-y-1.5 pl-5">
                {SHARE.steps.map((step) => (
                  <li key={step}>{step}</li>
                ))}
              </ol>

              <ul className="list-disc space-y-1 pl-5 text-[12.5px] leading-relaxed">
                {SHARE.notes.map((note) => (
                  <li key={note}>{note}</li>
                ))}
              </ul>
            </div>
          </Card>

          <Card icon={Cpu} title="model gateway">
            {health === null ? (
              <p className="font-body text-[13px] text-muted-foreground">Checking…</p>
            ) : health?.ok ? (
              <p className="font-body text-[13px] text-[#eef3f8]">
                <span className="mr-2 inline-block h-2 w-2 rounded-full bg-emerald-400 align-middle" />
                Online — answered at {health?.time ? new Date(health.time).toLocaleTimeString() : "just now"}
              </p>
            ) : (
              <p className="font-body text-[13px] text-red-300">
                The gateway did not answer. Check the server: <span className="font-mono">docker ps</span> and{" "}
                <span className="font-mono">journalctl -u xecutr-frontend -n 20</span>
              </p>
            )}
            <p className="mt-2 font-mono text-[10px] uppercase tracking-[0.14em] text-[#b0c4de]">
              context window · {CONTEXT_TOKENS.toLocaleString()} tokens per turn
            </p>
            <p className="mt-1 font-body text-[11.5px] leading-relaxed text-muted-foreground">
              The whole conversation is stored; each request sends the newest turns up to that budget
              and a digest of the older ones. Set <span className="font-mono">XECUTR_CONTEXT_TOKENS</span>{" "}
              to change it without a deploy.
            </p>

            {routing && routing.heavy.length > 0 && (
              <div className="mt-3 space-y-1.5 border-t border-white/10 pt-3 font-body text-[12.5px] leading-relaxed text-[#eef3f8]">
                <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-[#b0c4de]">
                  routing · the class of the turn decides
                </p>
                <p>
                  <span className="text-[#b0c4de]">any turn</span> — fastest free provider, then the
                  next fastest, then this server's 3B, then its 9B
                </p>
                <p>
                  <span className="text-[#b0c4de]">heavy</span> — the strongest model, then the next
                  strongest, then this server's 9B, then its 3B
                  {routing.paidJobs ? ", and a paid key may be spent" : " — a paid key never (GATEWAY_PAID_JOBS=off)"}
                </p>
                <p className="text-muted-foreground">
                  heavy is any of: {routing.heavy.join(", ")}; a prompt over{" "}
                  {routing.longTurn.toLocaleString()} characters; or more than {routing.manyFiles}{" "}
                  project files. A pinned model wins over all of it, and a pasted image still forces a
                  vision model.
                </p>
              </div>
            )}

            <div className="mt-3 space-y-1.5 border-t border-white/10 pt-3 font-body text-[12.5px] leading-relaxed text-[#eef3f8]">
              <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-[#b0c4de]">
                free tiers · the order the chain tries them
              </p>
              {chain === undefined ? (
                <p className="text-muted-foreground">Reading the gateway…</p>
              ) : chain.length === 0 ? (
                <p className="text-muted-foreground">
                  No provider answered the catalogue. Add a key, or pull a model on this server.
                </p>
              ) : (
                <ol className="space-y-1">
                  {chain.map((provider, index) => (
                    <li key={provider.id} className="flex items-baseline gap-2">
                      <span className="w-3 shrink-0 font-mono text-[10px] text-muted-foreground">
                        {index + 1}
                      </span>
                      <span className="min-w-0 flex-1 truncate">{provider.label}</span>
                      <span className="shrink-0 font-mono text-[9px] uppercase tracking-[0.14em] text-muted-foreground">
                        {provider.keyless ? "keyless" : "key"}
                        {provider.cooling > 0 ? ` · ${Math.ceil(provider.cooling / 60)}m` : ""}
                      </span>
                    </li>
                  ))}
                </ol>
              )}
              <p className="text-muted-foreground">
                Two are keyless: Pollinations (one model, a few seconds) and OVHcloud's open models
                (2 requests a minute per model). A free key — Groq, Google AI, Cerebras — sits ahead
                of both, and FreeLLMAPI holds every tier added to it behind one “auto” model. The
                commands to list the known tiers, probe a keyless one and add a key are in the server
                note <span className="font-mono text-[11px]">scratchpad/find-free-models.txt</span>.
              </p>
            </div>
          </Card>

          <Card icon={Users} title="anonymous trial usage (per address per day)">
            {usageError ? (
              <p className="font-body text-[13px] text-red-300">{usageError}</p>
            ) : !usage ? (
              <p className="font-body text-[13px] text-muted-foreground">Loading…</p>
            ) : usage.rows.length === 0 ? (
              <p className="font-body text-[13px] text-muted-foreground">No anonymous turns yet.</p>
            ) : (
              <>
                <p className="mb-3 font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
                  limit {usage.limit} turns / address / day · {usage.rows.length} addresses seen
                </p>
                <div className="max-h-72 overflow-auto">
                  <table className="w-full font-mono text-[11px]">
                    <thead>
                      <tr className="text-left text-muted-foreground">
                        <th className="pb-2 pr-4 font-normal">day</th>
                        <th className="pb-2 pr-4 font-normal">address (hashed)</th>
                        <th className="pb-2 font-normal">turns</th>
                      </tr>
                    </thead>
                    <tbody className="text-[#eef3f8]">
                      {usage.rows.map((row) => (
                        <tr key={row.id} className={row.count >= usage.limit ? "text-red-300" : ""}>
                          <td className="py-1 pr-4">{row.day}</td>
                          <td className="py-1 pr-4">{row.ip_hash}…</td>
                          <td className="py-1">{row.count}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </Card>

          <p className="flex items-center gap-2 font-mono text-[10px] uppercase tracking-[0.16em] text-muted-foreground">
            <Activity className="h-3 w-3" strokeWidth={1.6} />
            member management and password resets live in the Base44 builder's Members area
          </p>
        </div>
      </main>
    </div>
  );
}
