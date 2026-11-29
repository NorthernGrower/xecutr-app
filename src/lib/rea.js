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
