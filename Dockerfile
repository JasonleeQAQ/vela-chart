ARG BASE=node:lts-alpine
FROM ${BASE} AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --include=dev --no-audit --no-fund
COPY index.html tsconfig.json ./
COPY src ./src
RUN npx tsc -p . && npx vite build && npm prune --omit=dev --no-audit --no-fund

FROM ${BASE}
LABEL org.opencontainers.image.source="https://github.com/JasonleeQAQ/vela-chart" org.opencontainers.image.licenses="AGPL-3.0-only"
WORKDIR /app
COPY package.json ./
COPY --from=build /src/node_modules/ ./node_modules/
COPY --from=build /src/dist ./dist
COPY server ./server
USER node
EXPOSE 8080
CMD ["node", "server/index.mjs"]
