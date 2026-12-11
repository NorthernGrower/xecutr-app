import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireUser } from "@/lib/auth-middleware";
import { postRea } from "@/lib/xecutr.server";

/**
 * REA (github.com/morluto/rea) as the project's inspection tool.
 *
 * The harness has no MCP client, so REA is not registered the way its setup
 * script does it. Instead the gateway runs its CLI on this machine
 * (deploy/gateway/rea.cjs): a public repository is cloned shallow and read
 * statically, and the evidence comes back as text. JavaScript, Electron and .NET
 * need no decompiler; a native binary would need Hopper, Ghidra or IDA, which
 * this server does not run.
 */

/** `[[rea: owner/repo]]` — the line the model ends a request with. */
const MARKER = /\[\[\s*rea\s*:\s*([^\]\n]{1,140})\s*\]\]/i;

/** Pulls the marker out of a reply: what is shown, and what to inspect. */
export function splitRea(text) {
  const raw = String(text || "");
  const match = MARKER.exec(raw);
  if (!match) return { text: raw, target: "" };
  return {
    text: raw.replace(MARKER, "").replace(/\n{3,}/g, "\n\n").trim(),
    target: match[1].trim(),
  };
}

/** The message a person sends back once the evidence has arrived. */
export function reaMessage(target, evidence) {
  return `REA evidence for ${target}:\n\`\`\`\n${evidence}\n\`\`\`\n\nUse it to answer what I asked, and say which parts are uncertain.`;
}

/** One reverse-engineering inspection on the server. */
export const reaInspect = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .validator(z.object({ target: z.string().min(3).max(140) }))
  .handler(({ data }) => postRea(data.target));

/**
 * A web page instead of a repository.
 *
 * REA's own web analysis drives a CDP browser, which this server does not run,
 * so a URL is read the way the app's own inspector reads one: the page is
 * fetched and its markup, scripts, frameworks and endpoints are reported. It is
 * a static look, not a debugger — the evidence says what it could and could not
 * see.
 */
export const reaInspectWeb = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .validator(z.object({ url: z.string().min(8).max(2000) }))
  .handler(async ({ data }) => {
    const { analyzeWebsite } = await import("@/lib/inspect/website");
    try {
      const report = await analyzeWebsite(data.url);
      if (report?.error) return { ok: false, error: report.error };
      return {
        ok: true,
        target: report.target || data.url,
        evidence: JSON.stringify(report, null, 2).slice(0, 6000),
      };
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  });

/** The message a person sends back once web evidence has arrived. */
export function reaWebMessage(url, evidence) {
  return `What a static read of ${url} shows:\n\`\`\`json\n${evidence}\n\`\`\`\n\nUse it to answer what I asked, and say which parts are uncertain.`;
}
