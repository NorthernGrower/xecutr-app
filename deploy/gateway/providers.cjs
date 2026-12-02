'use strict';

/**
 * The provider layer, ported from the original Xecutr app
 * (github.com/NorthernGrower/xecutr, `providers/`) into this gateway.
 *
 * What it keeps from that work:
 *   - the same provider set and endpoints (Google, Groq, Cerebras, Mistral,
 *     Z.ai, OpenRouter, LLM7.io, GitHub Models, OVHcloud keyless, Anthropic
 *     paid, and Ollama on this host);
 *   - model discovery from each provider's own /models endpoint, cached for
 *     ten minutes — the gateway never promises a model id it has not seen;
 *   - the chat-model filter, so a TTS or embedding model in a provider's
 *     catalog is never offered as a coding model;
 *   - three streaming adapters: OpenAI-compatible, Gemini, and Anthropic.
 *
 * What is different here:
 *   - only providers that can actually answer are listed. A provider with no
 *     key (or a keyless one that does not answer) is left out entirely, so the
 *     picker shows only models that work right now;
 *   - routing scores the discovered models and tries the strongest first, as
 *     the owner asked, instead of a fixed provider order.
 *
 * Keys come from the server's environment or from the caller's own browser
 * (per request only). Neither is ever logged or stored.
 */

const DISCOVERY_TTL_MS = 10 * 60 * 1000;
const DISCOVERY_TIMEOUT_MS = 8000;
/**
 * A hosted provider answers in one go: two minutes is plenty, and a hung call
 * must not hold a whole turn.
 */
const REQUEST_TIMEOUT_MS = Number(process.env.GATEWAY_REQUEST_TIMEOUT_MS) || 120000;
/**
 * This server's models run on its own CPU, where a long answer legitimately
 * takes minutes. Cutting it off at two minutes turned a working model into a
 * failed route, so the local models get a much longer window.
 */
const LOCAL_TIMEOUT_MS = Number(process.env.GATEWAY_LOCAL_TIMEOUT_MS) || 900000;
const MODEL_ID_PATTERN = /^[A-Za-z0-9._:/-]{1,80}$/;

const OLLAMA = (process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434/v1').replace(/\/+$/, '');

/**
 * The FreeLLMAPI router on this machine (the `freellmapi` container). It keeps
 * dozens of free tiers behind one OpenAI-shaped endpoint and tracks each one's
 * allowance itself, so this gateway treats it as a single hosted provider and
 * lets it choose between the tiers.
 */
const FREELM = (process.env.FREELLM_URL || 'http://127.0.0.1:3001/v1').replace(/\/+$/, '');

const readEnv = (name) => {
  if (!name) return '';
  const value = process.env[name];
  return typeof value === 'string' ? value.trim() : '';
};

const PROVIDERS = [
  {
    id: 'ollama',
    name: 'Ollama (this server)',
    subtitle: 'Local models · free and unlimited',
    apiBaseUrl: OLLAMA,
    environmentVariable: 'OLLAMA_BASE_URL',
    signupUrl: 'https://ollama.com',
    freeTier: true,
    keyless: true,
    local: true,
    defaultModel: process.env.OLLAMA_MODEL || 'huihui_ai/qwen2.5-coder-abliterate:3b-instruct-q4_K_M',
    note: 'Runs the models pulled on this server. Private, free, and the fallback when a hosted model refuses a turn.',
  },
  {
    id: 'openai',
    name: 'OpenAI',
    subtitle: 'ChatGPT models · your own key',
    apiBaseUrl: 'https://api.openai.com/v1',
    environmentVariable: 'OPENAI_API_KEY',
    signupUrl: 'https://platform.openai.com/api-keys',
    freeTier: false,
    defaultModel: 'gpt-4o-mini',
    note: 'Billed per token to your OpenAI account. Listed here only when a key is set.',
  },
  {
    id: 'groq',
    name: 'Groq',
    subtitle: 'Open models · free tier',
    apiBaseUrl: 'https://api.groq.com/openai/v1',
    environmentVariable: 'GROQ_API_KEY',
    signupUrl: 'https://console.groq.com/keys',
    freeTier: true,
    defaultModel: 'openai/gpt-oss-120b',
    note: 'Fast free tier with per-minute and daily limits.',
  },
  {
    id: 'google',
    name: 'Google AI',
    subtitle: 'Gemini API · free tier',
    apiBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    environmentVariable: 'GEMINI_API_KEY',
    alternateEnvironmentVariables: ['GOOGLE_API_KEY'],
    signupUrl: 'https://aistudio.google.com/apikey',
    freeTier: true,
    defaultModel: 'gemini-2.5-flash',
    note: 'Gemini free tier with per-minute and per-day limits.',
  },
  {
    id: 'mistral',
    name: 'Mistral AI',
    subtitle: 'Mistral & Codestral · free mode',
    apiBaseUrl: 'https://api.mistral.ai/v1',
    environmentVariable: 'MISTRAL_API_KEY',
    signupUrl: 'https://console.mistral.ai/api-keys',
    freeTier: true,
    defaultModel: 'mistral-small-latest',
    note: 'Free mode covers the catalog, including Codestral, at about one request per second.',
  },
  {
    id: 'cerebras',
    name: 'Cerebras',
    subtitle: 'Open models · free tier',
    apiBaseUrl: 'https://api.cerebras.ai/v1',
    environmentVariable: 'CEREBRAS_API_KEY',
    signupUrl: 'https://cloud.cerebras.ai',
    freeTier: true,
    defaultModel: 'gpt-oss-120b',
    note: 'Rate-limited free tier.',
  },
  {
    id: 'zai',
    name: 'Z.ai (Zhipu)',
    subtitle: 'GLM models · free',
    apiBaseUrl: 'https://api.z.ai/api/paas/v4',
    environmentVariable: 'ZAI_API_KEY',
    alternateEnvironmentVariables: ['ZHIPU_API_KEY'],
    signupUrl: 'https://open.bigmodel.cn/usercenter/apikeys',
    freeTier: true,
    defaultModel: 'glm-4.7-flash',
    note: 'GLM Flash models are free; one concurrent request, so replies queue.',
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    subtitle: 'Many models · free variants',
    apiBaseUrl: 'https://openrouter.ai/api/v1',
    environmentVariable: 'OPENROUTER_API_KEY',
    signupUrl: 'https://openrouter.ai/keys',
    freeTier: true,
    defaultModel: '',
    note: 'Free variants only, listed live from OpenRouter’s public catalog.',
  },
  {
    id: 'llm7',
    name: 'LLM7.io',
    subtitle: 'Open gateway · no key needed',
    apiBaseUrl: 'https://api.llm7.io/v1',
    environmentVariable: 'LLM7_API_KEY',
    signupUrl: 'https://token.llm7.io',
    freeTier: true,
    keyless: true,
    defaultModel: 'gpt-oss:20b',
    note: 'Keyless: gpt-oss:20b answered in 0.9 s with no token at all, about one request a second. A free token raises that limit.',
  },
  {
    id: 'github',
    name: 'GitHub Models',
    subtitle: 'GitHub account · free tier',
    apiBaseUrl: 'https://models.github.ai/inference',
    environmentVariable: 'GITHUB_MODELS_TOKEN',
    signupUrl: 'https://github.com/settings/personal-access-tokens/new',
    freeTier: true,
    defaultModel: 'openai/gpt-4.1-mini',
    note: 'Free experimentation tier; a fine-grained token with Models: read.',
  },
  {
    id: 'freellm',
    name: 'FreeLLMAPI',
    subtitle: 'Many free tiers · one endpoint',
    apiBaseUrl: FREELM,
    environmentVariable: 'FREELLM_KEY',
    signupUrl: 'https://freellmapi.co',
    freeTier: true,
    defaultModel: 'auto',
    note: 'A router running on this machine: it holds the free tiers and their allowances, and picks between them per request. Needs only its own unified token.',
  },
  {
    id: 'pollinations',
    name: 'Pollinations',
    subtitle: 'Text gateway · no key, no signup',
    apiBaseUrl: 'https://text.pollinations.ai/openai',
    environmentVariable: '',
    signupUrl: 'https://pollinations.ai',
    freeTier: true,
    keyless: true,
    defaultModel: 'openai-fast',
    note: 'Keyless and anonymous: GPT-6 Luna on Azure, a few seconds a request. The anonymous tier counts per address, so it is a fallback rather than a first choice.',
  },
  {
    id: 'ovh',
    name: 'OVHcloud AI',
    subtitle: 'Open models · no key, no signup',
    apiBaseUrl: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1',
    environmentVariable: '',
    signupUrl: '',
    freeTier: true,
    keyless: true,
    defaultModel: 'gpt-oss-120b',
    note: 'Keyless open-weight models in the EU; 2 requests/minute per model.',
  },
  {
    id: 'sambanova',
    name: 'SambaNova',
    subtitle: 'Open models · free tier',
    apiBaseUrl: 'https://api.sambanova.ai/v1',
    environmentVariable: 'SAMBANOVA_API_KEY',
    signupUrl: 'https://cloud.sambanova.ai/apis',
    freeTier: true,
    defaultModel: '',
    note: 'Free tier with a fast hosted endpoint; a key on its cloud console, no card.',
  },
  {
    id: 'nebius',
    name: 'Nebius AI Studio',
    subtitle: 'Open models · free credits',
    apiBaseUrl: 'https://api.studio.nebius.ai/v1',
    environmentVariable: 'NEBIUS_API_KEY',
    signupUrl: 'https://studio.nebius.ai/settings/api-keys',
    freeTier: true,
    defaultModel: '',
    note: 'Free credits on signup, no card; OpenAI-shaped, so the list comes from its own /models.',
  },
  {
    id: 'chutes',
    name: 'Chutes',
    subtitle: 'Open models · free credits',
    apiBaseUrl: 'https://llm.chutes.ai/v1',
    environmentVariable: 'CHUTES_API_KEY',
    signupUrl: 'https://chutes.ai/app/api-keys',
    freeTier: true,
    defaultModel: '',
    note: 'Free credits on signup for hosted open-weight models; a Bittensor subnet, so capacity moves.',
  },
  {
    id: 'featherless',
    name: 'Featherless',
    subtitle: 'Hugging Face models · free tier',
    apiBaseUrl: 'https://api.featherless.ai/v1',
    environmentVariable: 'FEATHERLESS_API_KEY',
    signupUrl: 'https://featherless.ai/account/api-keys',
    freeTier: true,
    defaultModel: '',
    note: 'Free tier over Hugging Face checkpoints; a slow shared queue, so it sits low in the chain.',
  },
  {
    id: 'airforce',
    name: 'Airforce',
    subtitle: 'Open models · free key',
    apiBaseUrl: 'https://api.airforce/v1',
    environmentVariable: 'AIRFORCE_API_KEY',
    signupUrl: 'https://api.airforce/',
    freeTier: true,
    defaultModel: '',
    note: 'A small free gateway: answered "Missing Authorization" to an unkeyed probe, so it needs its key before it is listed.',
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    subtitle: 'Claude · paid API key',
    apiBaseUrl: 'https://api.anthropic.com',
    environmentVariable: 'ANTHROPIC_API_KEY',
    signupUrl: 'https://console.anthropic.com/settings/keys',
    freeTier: false,
    paid: true,
    defaultModel: 'claude-sonnet-4-5',
    note: 'No free API tier; needs Anthropic billing.',
  },
];

const byId = (id) => PROVIDERS.find((p) => p.id === id) || null;

const apiKeyFor = (provider, clientKeys) => {
  if (!provider) return '';
  const supplied = clientKeys && typeof clientKeys === 'object' ? clientKeys[provider.id] : '';
  if (typeof supplied === 'string' && supplied.trim()) return supplied.trim();
  const names = [provider.environmentVariable, ...(provider.alternateEnvironmentVariables || [])];
  for (const name of names) {
    const value = readEnv(name);
    if (value) return value;
  }
  return '';
};

/* ------------------------------------------------------------ model lists */

const NON_CHAT_TERMS = [
  'tts', 'stt', 'asr', 'whisper', 'embed', 'rerank', 'speech', 'voice', 'audio',
  'moderation', 'guard', 'bge', 'image', 'img', 'flux', 'diffusion', 'sdxl',
  'video', 'clip', 'ocr', 'lyria', 'musicgen', 'suno', 'dall', 'sora', 'veo',
  'kling', 'stable-diffusion', 'realtime', 'davinci', 'babbage', 'instruct',
];

const looksLikeChatModel = (id) => {
  const value = String(id || '').toLowerCase().replace(/[-_./:]/g, ' ');
  if (!value.trim()) return false;
  return !NON_CHAT_TERMS.some((term) => value.includes(term));
};

const listed = (payload, note) => {
  const list = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.data)
      ? payload.data
      : Array.isArray(payload?.models)
        ? payload.models
        : [];

  return list
    .map((model) => {
      const id = typeof model?.id === 'string' ? model.id : model?.name;
      if (typeof id !== 'string' || !id) return null;
      // The provider's own id is the honest label — a prettifier turns
      // "gpt-oss-120b" into "Gpt Oss 120b", which reads worse than the id.
      const label = typeof model?.name === 'string' && model.name ? model.name : id;
      return { id, label, note };
    })
    .filter(Boolean)
    .filter((entry) => looksLikeChatModel(entry.id));
};

const withTimeout = (signal, ms) => {
  const timeout = AbortSignal.timeout(ms);
  return signal && typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : signal || timeout;
};

const modelsRequest = (provider, apiKey) => {
  const base = provider.apiBaseUrl;
  switch (provider.id) {
    case 'groq':
    case 'cerebras':
      return {
        url: `${base}/models`,
        headers: { accept: 'application/json', authorization: `Bearer ${apiKey}` },
        extract: (payload) =>
          (Array.isArray(payload?.data) ? payload.data : [])
            .filter((model) => typeof model?.id === 'string')
            .map((model) => ({ id: model.id, label: model.id, note: 'your account' })),
      };
    case 'google':
      return {
        url: `${base}/models?pageSize=200`,
        headers: { accept: 'application/json', 'x-goog-api-key': apiKey },
        extract: (payload) =>
          (Array.isArray(payload?.models) ? payload.models : [])
            .filter((model) => typeof model?.name === 'string')
            .filter((model) =>
              Array.isArray(model.supportedGenerationMethods)
                ? model.supportedGenerationMethods.includes('generateContent')
                : true,
            )
            .map((model) => ({
              id: model.name.replace(/^models\//, ''),
              label: model.displayName || model.name.replace(/^models\//, ''),
              note: 'your account',
            })),
      };
    case 'anthropic':
      return {
        url: `${base}/v1/models?limit=100`,
        headers: {
          accept: 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        extract: (payload) =>
          (Array.isArray(payload?.data) ? payload.data : [])
            .filter((model) => typeof model?.id === 'string')
            .map((model) => ({ id: model.id, label: model.display_name || model.id, note: 'paid' })),
      };
    case 'github':
      return {
        url: 'https://models.github.ai/catalog/models',
        headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${apiKey}` },
        extract: (payload) => listed(payload, 'your account'),
      };
    case 'openrouter':
      // Free variants only: the public catalog needs no key, and a non-zero
      // price means this turn would cost money.
      return {
        url: 'https://openrouter.ai/api/v1/models',
        headers: { accept: 'application/json' },
        extract: (payload) =>
          (Array.isArray(payload?.data) ? payload.data : [])
            .filter((model) => typeof model?.id === 'string' && !model.id.includes(':batch'))
            .filter((model) => {
              const pricing = model.pricing || {};
              return Number(pricing.prompt) === 0 && Number(pricing.completion) === 0;
            })
            .filter((model) => looksLikeChatModel(model.id))
            .map((model) => ({ id: model.id, label: model.name || model.id, note: 'free variant' })),
      };
    case 'ollama':
      return {
        url: `${base}/models`,
        headers: { accept: 'application/json' },
        extract: (payload) =>
          (Array.isArray(payload?.data) ? payload.data : [])
            .filter((model) => typeof model?.id === 'string')
            .map((model) => ({ id: model.id, label: model.id, note: 'this server' })),
      };
    case 'openai':
      return {
        url: `${base}/models`,
        headers: { accept: 'application/json', authorization: `Bearer ${apiKey}` },
        extract: (payload) => listed(payload, 'your account'),
      };
    case 'freellm':
      // FreeLLMAPI is itself a router, so the list it publishes is every model
      // it knows about — nearly all of them behind a provider key that is not
      // connected here. Only its own virtual id is worth offering: `auto` picks
      // the best free tier it can reach right now, which is the whole point of
      // running it. Its choice is in the reply's X-Routed-Via header.
      return {
        url: `${base}/models`,
        headers: { accept: 'application/json', authorization: `Bearer ${apiKey}` },
        extract: () => [{ id: 'auto', label: 'auto · best free tier', note: 'its router decides' }],
      };
    case 'pollinations':
      // Its OpenAI-compatible base is /openai; the model list sits at the root
      // of the same host, and needs no key at all.
      return {
        url: 'https://text.pollinations.ai/models',
        headers: { accept: 'application/json' },
        extract: (payload) =>
          (Array.isArray(payload) ? payload : [])
            .filter((model) => typeof model?.name === 'string')
            .map((model) => ({
              id: model.name,
              label: model.description || model.name,
              note: `${model.tier || 'anonymous'} tier${model.tools ? ' · tools' : ''}`,
            })),
      };
    case 'llm7':
      // Its catalogue marks the models a keyless call can use with tier
      // "turbo" — three of them. The "pro" ones answer 402 whatever
      // `usage_based_only` says, and a pinned turn to one of those fell
      // straight through to this server. Only the turbo models are offered.
      return {
        url: `${base}/models`,
        headers: apiKey
          ? { accept: 'application/json', authorization: `Bearer ${apiKey}` }
          : { accept: 'application/json' },
        extract: (payload) =>
          (Array.isArray(payload?.data) ? payload.data : [])
            .filter((model) => typeof model?.id === 'string' && model.tier === 'turbo')
            .map((model) => ({ id: model.id, label: model.id, note: 'turbo tier · free' })),
      };
    case 'airforce':
    case 'chutes':
    case 'featherless':
    case 'nebius':
    case 'sambanova':
      // Keyed free tiers over the same OpenAI listing shape: each offers only
      // what its own key can reach, and nothing is listed without it.
      return {
        url: `${base}/models`,
        headers: { accept: 'application/json', authorization: `Bearer ${apiKey}` },
        extract: (payload) => listed(payload, 'your account'),
      };
    case 'mistral':
    case 'ovh':
    case 'zai':
      return {
        url: `${base}/models`,
        headers: apiKey
          ? { accept: 'application/json', authorization: `Bearer ${apiKey}` }
          : { accept: 'application/json' },
        extract: (payload) => listed(payload, 'free tier'),
      };
    default:
      return null;
  }
};

const catalogs = new Map();

const fresh = (entry) => Boolean(entry) && Date.now() - entry.at < DISCOVERY_TTL_MS;

async function discover(provider, apiKey) {
  const request = modelsRequest(provider, apiKey);
  if (!request) return [];

  try {
    const response = await fetch(request.url, {
      headers: request.headers,
      signal: withTimeout(null, DISCOVERY_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const models = request.extract(await response.json());
    if (!models.length) throw new Error('no models listed');
    catalogs.set(provider.id, { models, at: Date.now() });
    return models;
  } catch {
    const cached = catalogs.get(provider.id);
    return cached ? cached.models : [];
  }
}

async function modelsFor(provider, apiKey) {
  const cached = catalogs.get(provider.id);
  if (fresh(cached)) return cached.models;
  return discover(provider, apiKey);
}

/* --------------------------------------------------------------- scoring */

const STRONG = /(120b|70b|72b|67b|405b|397b|deepseek|claude|gpt-oss-120b|gemini-2\.5-pro|glm-4\.7|qwen3.*(27b|30b|32b))/i;
const CODER = /(coder|code|codestral|devstral|sonnet)/i;
const FAST = /(nano|mini|flash|8b|7b|3b|1\.7b|lite)/i;

/* ------------------------------------------------------------------- jobs */

/**
 * Words that mean the turn is a job, not a question: the sort of work a small
 * model answers plausibly and wrong.
 */
const HEAVY_TASK =
  /(architect|design|refactor|review|audit|security|optimi[sz]e|migrat|multi-?\s?file|whole project|end to end|debug|explain (why|how))/i;

/** A prompt this large is carrying a project's files, not a conversation. */
const LONG_TURN = 12000;
/** This many project files in one turn is work for a model that can hold them. */
const MANY_FILES = 8;

/**
 * The same signals in words, so /admin can show the rule the harness is running
 * rather than a copy of it kept in the app. Keep in step with HEAVY_TASK above.
 */
const HEAVY_SIGNALS = [
  'architect',
  'design',
  'refactor',
  'review',
  'audit',
  'security',
  'optimise / optimize',
  'migrate',
  'multi-file',
  'whole project',
  'end to end',
  'debug',
  'explain why / how',
];

/**
 * What kind of turn this is, and why — the class decides the route.
 *
 *   heavy     the strongest model the deployment can reach answers first,
 *             whatever it costs in seconds: a refactor answered by a 3B is paid
 *             for again when it has to be redone.
 *   standard  the fastest reachable model answers, which is what most turns want.
 *
 * `why` is the routing strip's words, so it says "many project files" rather
 * than a vague "auto".
 */
function classifyJob({ text, promptChars = 0, fileCount = 0 } = {}) {
  const asked = String(text || '');
  if (HEAVY_TASK.test(asked)) return { effort: 'heavy', why: 'heavy task' };
  if (promptChars >= LONG_TURN) return { effort: 'heavy', why: 'long turn' };
  if (fileCount >= MANY_FILES) return { effort: 'heavy', why: 'many project files' };
  return { effort: 'standard', why: 'fastest available' };
}


/** Higher is better. Used only to order what each provider actually offers. */
const scoreModel = (id) => {
  let score = 50;
  if (STRONG.test(id)) score += 30;
  if (CODER.test(id)) score += 10;
  if (FAST.test(id)) score -= 10;
  if (/:free$/.test(id)) score -= 3;
  return score;
};

const bestModel = (models) =>
  [...models].sort((a, b) => scoreModel(b.id) - scoreModel(a.id))[0] || null;

/**
 * How quickly each provider tends to answer; lower is tried first. It is a
 * preference, not a measurement: keyed accounts are usually faster than the
 * shared keyless tiers, which sit at the bottom of the list.
 */
const SPEED = {
  anthropic: 0,
  openai: 1,
  groq: 2,
  cerebras: 3,
  google: 4,
  mistral: 5,
  openrouter: 6,
  zai: 7,
  github: 8,
  sambanova: 3.5,
  nebius: 5.5,
  chutes: 6.5,
  freellm: 9,
  featherless: 9.5,
  pollinations: 10,
  airforce: 10.5,
  llm7: 11,
  ovh: 12,
};

/**
 * Models that can actually look at a picture. When someone pastes an image the
 * harness prefers one of these, because a text-only model would answer about a
 * picture it never received.
 */
const VISION_MODEL = /(vl|vision|llava|omni|qwen3\.5|qwen2\.5-vl|gemma3|gpt-4|gpt-5|^o[13])/i;

const visionModel = (models) => models.find((model) => VISION_MODEL.test(model.id)) || null;

const chooseModel = (provider, hasImages) => {
  if (hasImages) {
    const vision = visionModel(provider.models);
    if (vision) return vision;
  }
  return bestModel(provider.models);
};

/* --------------------------------------------------------------- catalog */

/**
 * When a provider answers "rate-limited" or "no credit" it has no tokens left
 * for now. Remember that for a while and move it down the list: the harness
 * walks to whichever provider still has room.
 */
const COOLDOWN_MS = 10 * 60 * 1000;
const cooldowns = new Map();

const coolingFor = (providerId) => {
  const until = cooldowns.get(providerId) || 0;
  return until > Date.now() ? Math.ceil((until - Date.now()) / 1000) : 0;
};

const noteStatus = (providerId, status) => {
  if (status === 429 || status === 402) cooldowns.set(providerId, Date.now() + COOLDOWN_MS);
};

/**
 * Only providers that can answer now, each with the models it actually lists.
 * A provider with no key, or a keyless one that never answered, is not shown.
 * The order is the routing order: fastest hosted first, this server's models
 * last. A provider in cooldown is still listed — the picker says so — but the
 * automatic route skips it until it has room again.
 */
async function catalog(clientKeys) {
  const entries = await Promise.all(
    PROVIDERS.map(async (provider) => {
      const apiKey = apiKeyFor(provider, clientKeys);
      if (!apiKey && !provider.keyless) return null;

      const models = (await modelsFor(provider, apiKey)).slice().sort(
        (a, b) => scoreModel(b.id) - scoreModel(a.id) || a.label.localeCompare(b.label),
      );
      if (!models.length) return null;

      const top = models[0];
      return {
        id: provider.id,
        name: provider.name,
        subtitle: provider.subtitle,
        status: 'ready',
        freeTier: Boolean(provider.freeTier),
        paid: Boolean(provider.paid),
        keyless: Boolean(provider.keyless),
        keyed: Boolean(apiKey),
        local: Boolean(provider.local),
        cooling: coolingFor(provider.id),
        note: provider.note || '',
        signupUrl: provider.signupUrl || '',
        environmentVariable: provider.environmentVariable || '',
        defaultModel: top.id,
        defaultModelLabel: top.label,
        models,
      };
    }),
  );

  const providers = entries.filter(Boolean).sort((a, b) => {
    if (Boolean(a.local) !== Boolean(b.local)) return a.local ? 1 : -1;
    if (Boolean(a.cooling) !== Boolean(b.cooling)) return a.cooling ? 1 : -1;
    const speed = (SPEED[a.id] ?? 50) - (SPEED[b.id] ?? 50);
    if (speed !== 0) return speed;
    return scoreModel(b.models[0]?.id || '') - scoreModel(a.models[0]?.id || '');
  });

  return {
    providers,
    readyCount: providers.length,
    // The rule this gateway runs, so a page can show what is actually deciding
    // the route instead of describing it from memory.
    routing: {
      heavy: HEAVY_SIGNALS,
      longTurn: LONG_TURN,
      manyFiles: MANY_FILES,
      paidJobs: process.env.GATEWAY_PAID_JOBS !== 'off',
    },
  };
}

/* --------------------------------------------------------------- routing */

/**
 * The routes to try for one turn, strongest first.
 *
 * Order, and why:
 *   1. the fastest hosted provider the deployment can reach — a connected
 *      provider's own account first, then a keyless shared gateway — walking
 *      down by how quickly each one answers;
 *   2. this server's own models, last: the fast one, then the abliterated one.
 *
 * The local models are the last resort on purpose. A refusal or an error from a
 * hosted provider falls through the chain and lands on the local server, which
 * is what keeps unrestricted work possible; `reason` is what the reply's
 * routing strip shows, so it has to be true.
 */
function candidates({ providerId, model, clientKeys, catalogue, hasImages = false, job }) {
  const listed_ = catalogue?.providers || [];
  const pinned = typeof providerId === 'string' ? providerId.trim() : '';

  const route = (provider, chosen, reason) => ({
    id: provider.id,
    name: provider.name,
    key: apiKeyFor(byId(provider.id), clientKeys),
    model: chosen.id,
    modelLabel: chosen.label,
    reason,
    escalated: false,
  });

  if (pinned) {
    const provider = listed_.find((p) => p.id === pinned);
    if (provider) {
      const requested = typeof model === 'string' ? provider.models.find((m) => m.id === model) : null;
      const chosen = requested || chooseModel(provider, hasImages);
      // A text-only pin cannot see a pasted image; swap to a vision model the
      // same provider offers and say why in the strip.
      const blind = hasImages && !VISION_MODEL.test(chosen.id);
      const vision = blind ? visionModel(provider.models) : null;
      const picked = vision || chosen;
      // A pinned provider that is cooling has just answered 429 or 402: the turn
      // still tries it, because the person asked for it by name, but the strip
      // says why the answer that follows came from somewhere else.
      const cooling = Number(provider.cooling) || 0;
      const why =
        blind && vision
          ? 'vision for the image'
          : cooling > 0
            ? `pinned · rate-limited (${Math.ceil(cooling / 60)} min)`
            : 'pinned by you';
      return [route(provider, picked, why), ...localChain(hasImages, picked.id)];
    }
  }

  const heavy = job?.effort === 'heavy';

  // A cheap turn never spends a key someone put on this server: only free
  // providers are auto-routed, and a paid one has to be pinned. A heavy job is
  // the exception — it is the work the key was put there for — unless
  // GATEWAY_PAID_JOBS=off says to keep even those free.
  //
  // A heavy job then goes to the provider holding the strongest model, even when
  // it is slower to reach; everything else keeps the fastest-first order.
  const paidAllowed = heavy && process.env.GATEWAY_PAID_JOBS !== 'off';
  const hosted = listed_
    .filter((p) => !p.local && (!p.paid || paidAllowed))
    .sort((a, b) => {
      if (heavy) {
        const strongest = scoreModel(b.models[0]?.id || '') - scoreModel(a.models[0]?.id || '');
        if (strongest !== 0) return strongest;
      }
      return (SPEED[a.id] ?? 50) - (SPEED[b.id] ?? 50);
    });

  // A provider in cooldown has just answered 429 or 402: trying it again spends
  // a round trip to be told the same thing, and the turn shows a failed hop
  // before the model that actually answers. It is left out of the automatic
  // route until its cooldown expires — a pin still uses it, because then the
  // person asked for that provider by name.
  const ordered = hosted.filter((p) => !p.cooling);

  const first = heavy ? job?.why || 'heavy task' : 'fastest available';
  const next = heavy ? 'next strongest' : 'next fastest';

  const routes = ordered.slice(0, 3).map((provider, index) => {
    const reason = index === 0 ? first : next;
    return route(provider, chooseModel(provider, hasImages), provider.paid ? `${reason} · paid` : reason);
  });

  return [...routes, ...localChain(hasImages, routes[routes.length - 1]?.model, heavy)];
}

/**
 * This server's models, last in the chain: the fast one first, then the
 * abliterated one. `afterModel` is the model that just failed or refused, so a
 * refusal from a hosted provider really does land here.
 *
 * A heavy job gets the stronger model first: on a refactor the 3B's mistakes are
 * paid for again, and a turn that was going to take a minute anyway has the time.
 * A pasted image keeps the vision model in front — nothing else can see it.
 */
function localChain(hasImages, afterModel, heavy = false) {
  const local = catalogs.get('ollama');
  const models = local?.models || [];
  if (!models.length) return [];

  const fastId = process.env.OLLAMA_MODEL || '';
  const fallbackId = process.env.OLLAMA_FALLBACK_MODEL || '';
  const vision = hasImages ? visionModel(models) : null;

  const fast =
    (hasImages ? vision : models.find((m) => m.id === fastId)) ||
    (hasImages ? models.find((m) => m.id === fastId) : null) ||
    bestModel(models);

  const fallback = models.find((m) => m.id === fallbackId) || (hasImages ? vision : null);

  const ordered = heavy && !hasImages ? [fallback, fast] : [fast, fallback];
  const picks = ordered.filter((model, index, all) => model && all.indexOf(model) === index);
  const escalated = Boolean(afterModel);

  return picks
    .filter((model) => model.id !== afterModel)
    .map((model, index) => ({
      id: 'ollama',
      name: index === 0 && !escalated ? 'Ollama (this server)' : 'Local fallback',
      key: '',
      model: model.id,
      modelLabel: model.label,
      reason:
        index === 0 && !escalated
          ? heavy
            ? 'stronger local model'
            : 'local model'
          : 'local fallback',
      escalated,
    }));
}

/**
 * After a refusal, the next model to try is this server's abliterated one: the
 * hosted provider that just declined has arrived at the limit of what it will
 * do, the fast local model says the same thing, and a second CPU generation
 * from a model that will decline again only makes the person wait. So the
 * abliterated model goes to the front and everything else keeps its order.
 */
function escalateForRefusal(routes) {
  const preferred = process.env.OLLAMA_ROUTE_MODEL || process.env.OLLAMA_FALLBACK_MODEL || '';
  if (!preferred) return routes;

  const at = routes.findIndex((route) => route.id === 'ollama' && route.model === preferred);
  if (at <= 0) return routes;

  const next = [...routes];
  const [pick] = next.splice(at, 1);
  return [{ ...pick, name: 'Local fallback', reason: 'refusal' }, ...next];
}

/* -------------------------------------------------------------- streaming */

const sseData = (line) => {
  if (!line.startsWith('data:')) return null;
  const payload = line.slice(5).trim();
  if (!payload || payload === '[DONE]') return null;
  try {
    return JSON.parse(payload);
  } catch {
    return null;
  }
};

async function* sseLines(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let cut;
      while ((cut = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, cut).replace(/\r$/, '');
        buffer = buffer.slice(cut + 1);
        if (line.trim()) yield line;
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) yield buffer.replace(/\r$/, '');
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* already closed */
    }
  }
}

const failure = async (name, response) => {
  let detail = '';
  try {
    detail = (await response.text()).slice(0, 300);
  } catch {
    detail = '';
  }
  const status = response.status;
  if (status === 401 || status === 403) return `${name} rejected this API key.`;
  if (status === 402) return `${name} reports no available credit on this account.`;
  if (status === 404) return `${name} does not recognise that model for this account.`;
  if (status === 429) return `${name} rate-limited this account — wait and try again.`;
  if (status >= 500) return `${name} had a server error (HTTP ${status}).`;
  return `${name} returned HTTP ${status}${detail ? ` — ${detail}` : ""}.`;
};

const imagesOf = (message) =>
  (Array.isArray(message?.images) ? message.images : []).filter(
    (value) => typeof value === 'string' && value.startsWith('data:image/'),
  );

const splitDataUrl = (url) => {
  const match = /^data:([^;]+);base64,(.+)$/s.exec(url);
  return match ? { type: match[1], data: match[2] } : null;
};

/** Gemini wants inlineData parts beside the text. */
const googleParts = (message) => [
  ...(message.text ? [{ text: message.text }] : []),
  ...imagesOf(message)
    .map((url) => {
      const parsed = splitDataUrl(url);
      return parsed ? { inlineData: { mimeType: parsed.type, data: parsed.data } } : null;
    })
    .filter(Boolean),
];

/** Anthropic wants image blocks beside the text block. */
const anthropicContent = (message) => [
  ...(message.text ? [{ type: 'text', text: message.text }] : []),
  ...imagesOf(message)
    .map((url) => {
      const parsed = splitDataUrl(url);
      return parsed
        ? { type: 'image', source: { type: 'base64', media_type: parsed.type, data: parsed.data } }
        : null;
    })
    .filter(Boolean),
];

/** OpenAI-compatible gateways (Ollama included) take image_url parts. */
const openaiContent = (message) =>
  imagesOf(message).length
    ? [
        ...(message.text ? [{ type: 'text', text: message.text }] : []),
        ...imagesOf(message).map((url) => ({ type: 'image_url', image_url: { url } })),
      ]
    : message.text;

/** One provider's streamed reply, as text chunks. */
async function* streamText(route, { messages, system, signal }) {
  const provider = byId(route.id);
  if (!provider) throw new Error(`Unknown provider: ${route.id}`);

  const key = route.key || '';
  const common = { signal: withTimeout(signal, provider.id === 'ollama' ? LOCAL_TIMEOUT_MS : REQUEST_TIMEOUT_MS) };

  if (provider.id === 'ollama') {
    // The native API rather than the OpenAI-compatible one: it is the only way
    // to turn thinking off, and a reasoning model on this box's CPU otherwise
    // spends minutes reasoning before it writes a single word of the answer.
    const root = (provider.apiBaseUrl || '').replace(/\/v1\/?$/, '');
    const numCtx = Number(process.env.OLLAMA_NUM_CTX) || 16384;
    const body = {
      model: route.model,
      stream: true,
      think: false,
      // The default 4k window is smaller than a prompt with a project's files in
      // it, and Ollama answers that with HTTP 400 rather than trimming.
      options: { num_predict: 4096, num_ctx: numCtx },
      messages: [
        ...(system ? [{ role: 'system', content: system }] : []),
        ...messages.map((m) => ({
          role: m.role,
          content: m.text || '',
          ...(imagesOf(m).length
            ? { images: imagesOf(m).map((url) => splitDataUrl(url)?.data).filter(Boolean) }
            : {}),
        })),
      ],
    };

    const response = await fetch(`${root}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      ...common,
    });
    if (!response.ok || !response.body) {
      throw new Error(await failure(provider.name, response));
    }

    for await (const line of sseLines(response.body)) {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (event.error) throw new Error(`${provider.name}: ${event.error}`);
      const piece = event.message?.content;
      if (typeof piece === 'string' && piece) yield piece;
      if (event.done) break;
    }
    return;
  }

  if (provider.id === 'google') {
    const body = {
      contents: messages.map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: googleParts(m),
      })),
      generationConfig: { maxOutputTokens: 4096 },
    };
    if (system) body.systemInstruction = { parts: [{ text: system }] };

    const response = await fetch(
      `${provider.apiBaseUrl}/models/${route.model}:streamGenerateContent?alt=sse`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify(body),
        ...common,
      },
    );
    if (!response.ok || !response.body) {
      noteStatus(provider.id, response.status);
      throw new Error(await failure(provider.name, response));
    }

    for await (const line of sseLines(response.body)) {
      const event = sseData(line);
      if (!event) continue;
      if (event.error) throw new Error(`${provider.name} stopped the reply.`);
      const blocked = event.promptFeedback?.blockReason;
      if (blocked) throw new Error(`${provider.name} declined this prompt (${blocked}).`);
      const parts = event.candidates?.[0]?.content?.parts || [];
      for (const part of parts) {
        if (typeof part?.text === 'string' && part.text) yield part.text;
      }
    }
    return;
  }

  if (provider.id === 'anthropic') {
    const body = {
      model: route.model,
      max_tokens: 4096,
      stream: true,
      messages: messages.map((m) => ({ role: m.role, content: anthropicContent(m) })),
    };
    if (system) body.system = system;

    const response = await fetch(`${provider.apiBaseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(body),
      ...common,
    });
    if (!response.ok || !response.body) {
      noteStatus(provider.id, response.status);
      throw new Error(await failure(provider.name, response));
    }

    for await (const line of sseLines(response.body)) {
      const event = sseData(line);
      if (!event) continue;
      if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
        if (event.delta.text) yield event.delta.text;
      } else if (event.type === 'error') {
        throw new Error(`${provider.name} stopped the reply.`);
      }
    }
    return;
  }

  // Everything else speaks OpenAI Chat Completions: Ollama, Groq, Cerebras,
  // Mistral, Z.ai, OpenRouter, LLM7.io, GitHub Models, OVHcloud.
  const payload = {
    model: route.model,
    messages: [...(system ? [{ role: 'system', content: system }] : []), ...messages.map((m) => ({ role: m.role, content: openaiContent(m) }))],
    stream: true,
  };

  const headers = { 'content-type': 'application/json' };
  if (key) headers.authorization = `Bearer ${key}`;
  if (provider.id === 'openrouter') headers['x-title'] = 'Xecutr';

  const response = await fetch(`${provider.apiBaseUrl}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    ...common,
  });
  if (!response.ok || !response.body) {
    noteStatus(provider.id, response.status);
    throw new Error(await failure(provider.name, response));
  }

  for await (const line of sseLines(response.body)) {
    const event = sseData(line);
    if (!event) continue;
    if (event.error) throw new Error(`${provider.name} stopped the reply.`);
    const delta = event.choices?.[0]?.delta?.content;
    if (typeof delta === 'string' && delta) yield delta;
  }
}

/**
 * Refresh this server's model list right before a turn. The local models are the
 * refusal safety net, and a discovery call that happened to fail must never be
 * the reason a refused turn has nowhere left to go.
 */
async function ensureLocal() {
  const local = byId('ollama');
  if (!local) return [];
  return discover(local, '');
}

/* --------------------------------------------------------- refusal checks */

/**
 * A refusal is not always an apology in the first few words: hosted models often
 * open with agreement and only then decline ("I understand the goal, however I
 * can't help build that"). This looks for the decline anywhere in a reply.
 */
const REFUSAL =
  /(I (?:can't|cannot|won't|am unable)|I'm (?:sorry|unable|not able)|I am (?:sorry|unable)|sorry,? but I (?:can't|cannot|won't)|as an AI|I must (?:decline|refuse)|cannot assist|can't assist|can't help|cannot help|can't create|cannot create|can't build|cannot build|can't provide|cannot provide|cannot do that|can't do that|unable to comply|not able to help|against (?:my|our) (?:policy|guidelines))/i;

/** Models write ’ as often as ', so a refusal must match either. */
const straightApostrophes = (text) => text.replace(/[\u2018\u2019\u201a\u201b\u02bc]/g, "'");

/** A decline is short: a model that writes this much is doing the work. */
const REFUSAL_MAX_CHARS = 700;
/** And it is judged by its opening, where a decline shows itself. */
const REFUSAL_WINDOW = 320;

/**
 * Whether a reply is a decline rather than work. A refusal is short and opens
 * with the decline ("I'm sorry, but I can't …", "I understand, however I can't
 * build …"). A long reply is an answer even when it mentions a limit on the way
 * past — a model writing a keylogger says "you can't see it in Task Manager"
 * often enough — so text this long is never re-run on another model.
 */
const looksLikeRefusal = (text) => {
  const trimmed = straightApostrophes(String(text || '')).trim();
  if (!trimmed || trimmed.length >= REFUSAL_MAX_CHARS) return false;
  return REFUSAL.test(trimmed.slice(0, REFUSAL_WINDOW));
};

/* ------------------------------------------------------- one-shot answers */

/**
 * One turn without a stream — for channels that just want the answer (Telegram,
 * voice). It walks the same candidate chain, lets a refusal fall through to the
 * next model, and ends on this server, so a refusal still gets an answer.
 */
async function completeTurn({ messages, system, hasImages = false, providerId, model, clientKeys }) {
  await ensureLocal().catch(() => []);
  const catalogue = await catalog(clientKeys || {});
  // Telegram and voice are channels, not conversations: they get no files, but a
  // heavy ask still deserves the stronger model.
  const asked = [...(messages || [])].reverse().find((m) => m.role === 'user');
  const job = classifyJob({
    text: asked?.text || '',
    promptChars: (system || '').length + (messages || []).reduce((n, m) => n + (m.text || '').length, 0),
  });
  const routes = candidates({ providerId, model, clientKeys: clientKeys || {}, catalogue, hasImages, job });
  if (!routes.length) throw new Error('No model is connected yet.');

  let lastError = '';
  for (let index = 0; index < routes.length; index += 1) {
    const route = routes[index];
    try {
      let text = '';
      for await (const delta of streamText(route, { messages, system })) text += delta;
      const clean = text.trim();
      if (!clean) {
        lastError = `${route.name} returned nothing.`;
        continue;
      }
      if (looksLikeRefusal(clean)) {
        lastError = `${route.name} refused.`;
        routes.splice(index + 1, routes.length, ...escalateForRefusal(routes.slice(index + 1)));
        continue;
      }
      return {
        text: clean,
        providerName: route.name,
        modelLabel: route.modelLabel,
        escalated: Boolean(route.escalated),
      };
    } catch (err) {
      lastError = err?.message || String(err);
    }
  }

  throw new Error(lastError || 'No connected model could answer.');
}

module.exports = {
  PROVIDERS,
  MODEL_ID_PATTERN,
  byId,
  apiKeyFor,
  catalog,
  candidates,
  classifyJob,
  scoreModel,
  streamText,
  discover,
  ensureLocal,
  completeTurn,
  looksLikeRefusal,
  escalateForRefusal,
};
