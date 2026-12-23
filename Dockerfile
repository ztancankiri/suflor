# Deckwand server + phone app (PWA) in one image.
# The Chrome extension is not part of the image: build it locally (npm run build -w @deckwand/extension).

FROM node:24-alpine AS manifests
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/protocol/package.json packages/protocol/
COPY apps/server/package.json apps/server/
COPY apps/extension/package.json apps/extension/
COPY apps/pwa/package.json apps/pwa/

FROM manifests AS build
RUN npm ci --no-audit --no-fund
COPY tsconfig.base.json ./
COPY packages packages
COPY apps/server apps/server
COPY apps/pwa apps/pwa
RUN npm run build -w @deckwand/server && npm run build -w @deckwand/pwa

FROM manifests
ENV NODE_ENV=production
RUN npm ci --omit=dev --workspace @deckwand/server --no-audit --no-fund && npm cache clean --force
COPY --from=build /app/apps/server/dist apps/server/dist
COPY --from=build /app/apps/pwa/dist apps/pwa/dist
USER node
ENV PORT=8737
EXPOSE 8737
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8737)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "apps/server/dist/index.js"]
