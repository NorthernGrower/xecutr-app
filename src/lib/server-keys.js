/**
 * Provider keys for the whole deployment.
 *
 * A member's own key (Connections) is stored on their device and used for their
 * own turns only. A key placed on the server is different: it belongs to the
 * deployment, so every visitor's turn can use it — including the Base44-hosted
 * copy, which calls the same gateway. It never reaches a browser: the gateway
 * reads it from a root-only env file.
 *
 * The owner's copy-ready versions are /scratchpad/set-groq-key.txt and
 * /scratchpad/set-openai-key.txt.
 */

const RESTART = [
  "touch /root/.xecutr-providers.env /root/.xecutr-gateway.env /root/.xecutr-higgs.env",
  "&& chmod 600 /root/.xecutr-providers.env /root/.xecutr-gateway.env /root/.xecutr-higgs.env",
  "&& docker rm -f xecutr >/dev/null 2>&1",
  "&& docker run -d --name xecutr --restart unless-stopped --network host",
  "--env-file /root/.xecutr-providers.env",
  "--env-file /root/.xecutr-gateway.env",
  "--env-file /root/.xecutr-higgs.env",
  "-v /srv/xecutr/projects:/projects",
  "-e PROJECTS_DIR=/projects",
  "-e APP_DOMAIN=xecutr.cloud",
  "-e PORT=8080",
  "-e GATEWAY_HOST=127.0.0.1",
  "-e FRONTEND_URL=https://xecutr.cloud",
  "-e FRONTEND_ORIGIN=http://127.0.0.1:8082",
  "-e OLLAMA_BASE_URL=http://127.0.0.1:11434/v1",
  "-e OLLAMA_MODEL=huihui_ai/qwen2.5-coder-abliterate:3b-instruct-q4_K_M",
  "-e OLLAMA_ROUTE_MODEL=huihui_ai/qwen3.5-abliterated:9b-OmniCoder",
  "-e OLLAMA_FALLBACK_MODEL=huihui_ai/qwen3.5-abliterated:9b-OmniCoder",
  "-e MEDIA_URL=http://127.0.0.1:8090",
  "-e HIGGS_URL=http://127.0.0.1:3000",
  "xecutr >/dev/null",
].join(" ");

/**
 * The copy-ready line. It replaces that provider's own line rather than adding a
 * second one, then recreates the gateway — its environment is fixed when the
 * container is created, so `docker restart` would not read the new variable.
 */
const commandFor = (environmentVariable, placeholder) =>
  "touch /root/.xecutr-providers.env && chmod 600 /root/.xecutr-providers.env && " +
  `sed -i '/^${environmentVariable}=/d' /root/.xecutr-providers.env && ` +
  `printf '${environmentVariable}=%s\\n' '${placeholder}' >> /root/.xecutr-providers.env && ` +
  RESTART;

export const SITE_KEYS = [
  {
    id: "github",
    provider: "GitHub Models",
    environmentVariable: "GITHUB_MODELS_TOKEN",
    signupUrl: "https://github.com/settings/personal-access-tokens/new",
    note: "No new account: it uses the GitHub sign-in you already have. Create a fine-grained token with Models: read. Free tier, and it sees pasted images.",
    command: commandFor("GITHUB_MODELS_TOKEN", "github_pat_PASTE_TOKEN_HERE"),
  },
  {
    id: "groq",
    provider: "Groq",
    environmentVariable: "GROQ_API_KEY",
    signupUrl: "https://console.groq.com/keys",
    note: "Free tier, about 30 requests a minute — the fastest keyed tier. Adding this key puts Groq ahead of FreeLLMAPI, Pollinations and OVHcloud in the chain.",
    command: commandFor("GROQ_API_KEY", "gsk_PASTE_KEY_HERE"),
  },
  {
    id: "sambanova",
    provider: "SambaNova",
    environmentVariable: "SAMBANOVA_API_KEY",
    signupUrl: "https://cloud.sambanova.ai/apis",
    note: "Free tier, and one of the fastest hosted options. A key on its cloud console, no card.",
    command: commandFor("SAMBANOVA_API_KEY", "PASTE_KEY_HERE"),
  },
  {
    id: "nebius",
    provider: "Nebius AI Studio",
    environmentVariable: "NEBIUS_API_KEY",
    signupUrl: "https://studio.nebius.ai/settings/api-keys",
    note: "Free credits on signup, no card — OpenAI-shaped, so its own /models fills the picker.",
    command: commandFor("NEBIUS_API_KEY", "PASTE_KEY_HERE"),
  },
  {
    id: "chutes",
    provider: "Chutes",
    environmentVariable: "CHUTES_API_KEY",
    signupUrl: "https://chutes.ai/app/api-keys",
    note: "Free credits for hosted open-weight models; it is a Bittensor subnet, so capacity moves about.",
    command: commandFor("CHUTES_API_KEY", "PASTE_KEY_HERE"),
  },
  {
    id: "featherless",
    provider: "Featherless",
    environmentVariable: "FEATHERLESS_API_KEY",
    signupUrl: "https://featherless.ai/account/api-keys",
    note: "Free tier over Hugging Face checkpoints; a shared queue, so it sits low in the chain.",
    command: commandFor("FEATHERLESS_API_KEY", "PASTE_KEY_HERE"),
  },
  {
    id: "airforce",
    provider: "Airforce",
    environmentVariable: "AIRFORCE_API_KEY",
    signupUrl: "https://api.airforce/",
    note: "A small free gateway: an unkeyed probe answered “Missing Authorization”, so it needs this key before it is listed.",
    command: commandFor("AIRFORCE_API_KEY", "PASTE_KEY_HERE"),
  },
  {
    id: "openai",
    provider: "OpenAI",
    environmentVariable: "OPENAI_API_KEY",
    signupUrl: "https://platform.openai.com/api-keys",
    note: "Billed per token to the key's account — no free tier. GPT-4o/4.1/5 and o-series also see pasted images.",
    command: commandFor("OPENAI_API_KEY", "sk-PASTE_KEY_HERE"),
  },
].map((entry) => ({
  ...entry,
  check: "curl -s http://127.0.0.1:8080/api/providers",
}));

export const SITE_KEY = SITE_KEYS[0];

export const SITE_KEY_NOTES = [
  "The command appends, so other keys already in that file are kept; re-running one replaces that provider's own line.",
  "A shared key's allowance belongs to the whole key — every visitor spends from it. When it runs out the gateway cools that provider down for ten minutes and the chain moves on.",
  "Nothing is exposed to browsers: keys stay in a root-only file and reach the gateway as environment variables.",
  "A member's own key under Connections is still used first for that member's turns.",
  "/admin lists every provider in the order the chain tries them, so a key that landed shows up first.",
];
