# Build context: repository root (npm workspaces share the root lockfile).
FROM node:22-alpine AS build
WORKDIR /repo
COPY package.json package-lock.json ./
COPY apps/web/package.json apps/web/
COPY packages/protocol/package.json packages/protocol/
COPY adapters/mock/package.json adapters/mock/
RUN npm ci --workspace @watch-party/web --include-workspace-root=false
COPY packages/protocol/src packages/protocol/src
COPY apps/web apps/web
# The admin dashboard's Grafana link is baked in at build time (005 §8c).
ARG VITE_GRAFANA_URL=http://localhost:3000
ENV VITE_GRAFANA_URL=$VITE_GRAFANA_URL
RUN npm run build -w @watch-party/web

FROM nginx:1.29-alpine
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /repo/apps/web/dist /usr/share/nginx/html
EXPOSE 80
HEALTHCHECK --interval=10s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1/healthz || exit 1
