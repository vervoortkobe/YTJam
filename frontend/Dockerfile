# syntax=docker/dockerfile:1

FROM oven/bun:1-alpine
WORKDIR /app

# Install runtime dependencies from the lockfile first for better layer caching.
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

# Server + static SPA assets (plain HTML/CSS/JS — no build step needed).
COPY src ./src
COPY static ./static

ENV NODE_ENV=production \
    PORT=4400

EXPOSE 4400

USER bun
CMD ["bun", "src/index.ts"]
