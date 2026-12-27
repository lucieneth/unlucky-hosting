# syntax=docker/dockerfile:1

# The page and the compiled server are the same on every processor, so they are built only once.
FROM --platform=$BUILDPLATFORM node:24-bookworm AS build
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build

# better-sqlite3 has a part made for one processor.
FROM node:24-bookworm AS modules
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:24-bookworm-slim
# bzip2 unpacks restic. Mods that draw maps need fonts.
RUN apt-get update \
  && apt-get install -y --no-install-recommends bzip2 ca-certificates fontconfig fonts-dejavu-core tini tzdata \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /data /servers /backups \
  && chown 1000:1000 /data /servers /backups
WORKDIR /opt/unlucky-hosting
COPY --from=modules /build/node_modules ./node_modules
COPY --from=build /build/dist ./dist
COPY package.json LICENSE ./
COPY --chmod=755 deploy/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
ENV NODE_ENV=production UH_IMAGE=1 PORT=30253 MC_PORT_RANGE=25565-25587 TZ=UTC PUID=1000 PGID=1000
EXPOSE 30253
VOLUME ["/data", "/servers", "/backups"]
HEALTHCHECK --start-period=60s --interval=30s --timeout=5s \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}/api/v1/health`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
ENTRYPOINT ["tini", "-s", "--", "docker-entrypoint.sh"]
CMD ["node", "dist/supervisor/main.js"]
