/**
 * Stop the studio asking for a platform key.
 *
 * OpenHiggsfield refuses to send a generation until a key is saved: the "API
 * key" dialog opens by itself on load and nothing runs without that cookie. On
 * this server there is nothing to buy — the studio's calls go to the gateway's
 * adapter on 127.0.0.1, which lets this machine through without a key and asks
 * for one only for calls arriving from the internet.
 *
 * This runs at image build time, and fails the build if either replacement is
 * missing: an upstream reshuffle must not quietly bring the wall back.
 *
 *   node patch-credentials.mjs [path/to/app]
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.argv[2] || ".";
const FILE = join(ROOT, "src/generation/actions.ts");

const EDITS = [
  [
    "export async function hasPlatformCredentials() {\n  return (await readStoredCredentials()) !== null;\n}",
    [
      "export async function hasPlatformCredentials() {",
      "  // This server generates with its own models: there is no key to ask for,",
      "  // and the dialog that demands one never opens.",
      "  return true;",
      "}",
    ].join("\n"),
  ],
  [
    "  const stored = await readStoredCredentials();\n  if (!stored) throw new MissingCredentialsError();",
    [
      "  // Nothing saved is not a failure here. The adapter this server talks to",
      "  // ignores the key for calls from this machine, and the placeholder keeps",
      "  // the client's id:secret shape.",
      "  const stored = (await readStoredCredentials()) ?? decodeCredentials('{\"apiKey\":\"local:local\"}');",
      "  if (!stored) throw new MissingCredentialsError();",
    ].join("\n"),
  ],
];

let source = readFileSync(FILE, "utf8");

for (const [from, to] of EDITS) {
  if (!source.includes(from)) {
    console.error(
      `patch-credentials: ${FILE} no longer contains the code this replaces — the studio changed upstream.\n` +
        "Nothing was patched, and the image build stops here rather than shipping a studio that asks for a key again.",
    );
    process.exit(1);
  }
  source = source.replace(from, to);
}

writeFileSync(FILE, source);
console.log("patch-credentials: the studio no longer asks for a platform key");
