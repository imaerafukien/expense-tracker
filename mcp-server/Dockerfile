# Stage 1: Build TypeScript
FROM node:22-slim AS builder

WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src/ ./src/
RUN npm run build

# Stage 2: Production Container for Google Cloud Run
FROM node:22-slim AS runner

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8080
ENV GOOGLE_CLOUD_PROJECT=meowie-accounts-b85ee
ENV USE_FIREBASE_EMULATORS=false

COPY package*.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY config/ ./config/

EXPOSE 8080

CMD ["node", "dist/server.js"]
