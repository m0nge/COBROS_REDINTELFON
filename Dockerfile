FROM node:22-alpine AS builder

WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY . .

ARG VITE_SUPABASE_URL
ARG VITE_SUPABASE_ANON_KEY
ENV VITE_SUPABASE_URL=${VITE_SUPABASE_URL}
ENV VITE_SUPABASE_ANON_KEY=${VITE_SUPABASE_ANON_KEY}

RUN test -n "$VITE_SUPABASE_URL" \
  && test -n "$VITE_SUPABASE_ANON_KEY" \
  && npm run build

FROM node:22-alpine AS runner

WORKDIR /app
ENV NODE_ENV=production \
  PORT=3000

COPY package*.json ./
RUN apk add --no-cache curl \
  && npm ci --omit=dev \
  && npm cache clean --force

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/api ./api
COPY --from=builder /app/server ./server
COPY --from=builder /app/shared ./shared
COPY --from=builder /app/src/utils/managementEligibility.ts ./src/utils/managementEligibility.ts
COPY --from=builder /app/src/utils/moraLogic.ts ./src/utils/moraLogic.ts

RUN addgroup -S nodejs -g 1001 \
  && adduser -S nodeapp -u 1001 -G nodejs \
  && chown -R nodeapp:nodejs /app

USER nodeapp

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl --fail --silent --show-error http://127.0.0.1:3000/api/health >/dev/null || exit 1

CMD ["./node_modules/.bin/tsx", "server/coolify.ts"]
