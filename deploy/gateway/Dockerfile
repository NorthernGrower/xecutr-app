# The Xecutr model gateway: one Node file, talking to Ollama on the host.
# Built from this repo — there is no second (private) repo any more.
FROM node:22-slim

# REA (deploy/gateway/rea.cjs) clones a repository and reads it, so the image
# carries git and the CLI itself. Pinned: a newer release must be a deliberate
# change, not something a rebuild picks up.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates procps \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g rea-agents@6.10.1

WORKDIR /gw
COPY deploy/gateway/server.cjs .
COPY deploy/gateway/providers.cjs .
COPY deploy/gateway/telegram.cjs .
COPY deploy/gateway/projects.cjs .
COPY deploy/gateway/higgs.cjs .
COPY deploy/gateway/rea.cjs .

ENV PORT=8080
EXPOSE 8080
CMD ["node", "server.cjs"]
