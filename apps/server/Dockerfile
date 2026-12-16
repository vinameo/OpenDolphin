FROM node:24-alpine AS build
WORKDIR /repo
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/server/package.json apps/server/
RUN pnpm install --frozen-lockfile --filter @opendolphin/server
COPY apps/server apps/server
RUN pnpm --filter @opendolphin/server build \
 && pnpm --filter @opendolphin/server deploy --prod --legacy /app

FROM node:24-alpine
WORKDIR /app
COPY --from=build /app ./
# A new named volume takes over this owner
RUN mkdir /data && chown node:node /data
USER node
CMD ["node", "dist/main.js"]
