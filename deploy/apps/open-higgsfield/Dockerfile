# OpenHiggsfield (github.com/wide-trace/open-higgsfield) on this server.
#
# A Next.js 16 studio: it builds with pnpm and serves with `next start`. The
# generation itself needs a platform key, passed at run time as
# OPEN_HIGGSFIELD_READ_WRITE_TOKEN (and HF_API_BASE_URL when it is not the
# default); with neither, the studio loads and generation reports the missing key.
FROM node:22-slim

WORKDIR /app

RUN corepack enable

# Dependencies first, so a code change does not reinstall them.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

COPY . .

# The studio will not generate until a "platform key" is saved, and opens its key
# dialog on load. Here there is nothing to buy: generation goes to this server's
# own models through the gateway's adapter, which lets this machine through
# without a key. run.sh drops the patch in beside this Dockerfile's build context
# and the build stops if upstream has moved the code it rewrites.
COPY patch-credentials.mjs ./
RUN node patch-credentials.mjs

# Served at xecutr.cloud/higgs: Next needs that prefix at build time so its
# assets, RSC payloads and links all carry it. The upstream config is empty, so
# replacing it here loses nothing.
RUN printf '%s\n' \
    'import type { NextConfig } from "next";' \
    '' \
    'const nextConfig: NextConfig = { basePath: "/higgs", assetPrefix: "/higgs" };' \
    '' \
    'export default nextConfig;' > next.config.ts

RUN pnpm build

EXPOSE 3000
# Loopback only: the gateway proxies to it from this machine, so the studio has
# no reason to answer on the host's public address — where anything that found
# port 3000 would reach it without going through Caddy, /higgs or the adapter.
CMD ["npx", "next", "start", "-H", "127.0.0.1", "-p", "3000"]
