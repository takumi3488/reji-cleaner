# Build stage
FROM oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8 AS builder
WORKDIR /app

# Copy package files
COPY package.json bun.lock tsconfig.json ./

# Install dependencies
RUN bun install --frozen-lockfile

# Copy source code
COPY src /app/src

# Compile ahead of time to machine code. Type errors fail the build.
RUN bun compile --outfile reji-cleaner ./src/index.ts

# Runtime stage
FROM gcr.io/distroless/base-debian13@sha256:f4a335ca209e1d2ee873102c17c389ad0142e3d5b21aee2817e9cc9c01d87d20
WORKDIR /app

COPY --from=builder /app/reji-cleaner reji-cleaner

ENV NODE_ENV=production

# Expose port (adjust as needed)
EXPOSE 3000

# Start the application
CMD ["./reji-cleaner"]
