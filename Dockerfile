# ---- build stage: install npm deps (node-datachannel may need a compiler) ----
FROM node:22-bookworm-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 make g++ ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# ---- runtime stage ----
FROM node:22-bookworm-slim
# ffmpeg: transcodes TTS audio into the call. espeak-ng: offline TTS fallback.
# python3 + edge-tts: free neural Urdu/English voices (needs internet at call time).
RUN apt-get update && apt-get install -y --no-install-recommends \
      ffmpeg espeak-ng python3 python3-pip ca-certificates \
    && pip3 install --no-cache-dir --break-system-packages edge-tts \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY public ./public
# auth/ = WhatsApp session (SECRET), data/ = reminders. Mount as volumes.
RUN mkdir -p auth data && chown -R node:node /app
USER node
EXPOSE 3000
CMD ["node", "src/server.js"]
