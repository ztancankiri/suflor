# Slides Remote server + phone app (PWA) in one image.
# The Chrome extension is not part of the image: build it locally (npm run build -w extension).

FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY server/package.json server/
COPY extension/package.json extension/
COPY pwa/package.json pwa/
RUN npm ci --no-audit --no-fund
COPY shared shared
COPY server server
COPY pwa pwa
RUN npm run build -w server && npm run build -w pwa

FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY extension/package.json extension/
COPY pwa/package.json pwa/
RUN npm ci --omit=dev --workspace server --no-audit --no-fund && npm cache clean --force
COPY --from=build /app/server/dist server/dist
COPY --from=build /app/pwa/dist pwa/dist
USER node
ENV PORT=8737
EXPOSE 8737
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8737)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "server/dist/index.js"]
