FROM node:22-bookworm-slim AS builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1 \
    SE_STANDALONE=1
RUN npm run build

FROM node:22-bookworm-slim AS runner
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    HOSTNAME=0.0.0.0 \
    PORT=3000 \
    SE_DATA_DIR=/var/lib/essayharness
# Only what the server needs: the standalone folder can also hold project files
# that file tracing swept in.
COPY --from=builder --chown=node:node /app/.next/standalone/server.js /app/.next/standalone/package.json ./
COPY --from=builder --chown=node:node /app/.next/standalone/.next ./.next
COPY --from=builder --chown=node:node /app/.next/standalone/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/.next/static ./.next/static
COPY --from=builder --chown=node:node /app/public ./public
RUN mkdir -p /var/lib/essayharness && chown -R node:node /var/lib/essayharness
USER node
EXPOSE 3000
CMD ["node", "server.js"]
