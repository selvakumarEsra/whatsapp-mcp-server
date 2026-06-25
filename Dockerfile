# Node >= 22.5 for the built-in node:sqlite module used by ContactsDb.
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./

# Mount these at runtime so the WhatsApp session, media, and logs persist
# across container restarts (see docker-compose.yml).
VOLUME ["/app/config", "/app/media", "/app/logs"]
ENV WHATSAPP_CONFIG=/app/config/config.json

# The HTTP API binds 127.0.0.1 INSIDE the container (loopback-only invariant).
# It is therefore reachable only from within the container's network namespace.
# To reach it from the host: run with `--network host` (Linux) or `docker exec`
# into the container. EXPOSE is informational only. See DEPLOY.md.
EXPOSE 8788

CMD ["node", "dist/index.js"]
