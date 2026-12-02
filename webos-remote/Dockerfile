ARG BUILD_FROM=ghcr.io/home-assistant/aarch64-base:3.21
FROM ${BUILD_FROM}

RUN apk add --no-cache nodejs npm

WORKDIR /app
COPY app/package.json app/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY app/src ./src
COPY app/public ./public

ENV NODE_ENV=production
CMD ["node", "/app/src/main.js"]

LABEL io.hass.type="addon" io.hass.version="0.2.0"
