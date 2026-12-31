# syntax=docker/dockerfile:1

# ---- build stage ----
FROM golang:1.24-alpine AS build
WORKDIR /src

# github.com/mattn/go-sqlite3 is a CGO package, so the build needs a C compiler.
RUN apk add --no-cache gcc musl-dev

# Cache module downloads separately from the source.
COPY go.mod go.sum ./
RUN go mod download

COPY *.go ./
COPY internal ./internal
RUN CGO_ENABLED=1 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/ytjam-server .

# ---- runtime stage ----
FROM alpine:3.20
RUN apk add --no-cache ca-certificates
WORKDIR /app
COPY --from=build /out/ytjam-server /app/ytjam-server

ENV PORT=4401 \
    DB_PATH=/data/ytjam.db \
    SPOTIFY_API_URL=http://host.docker.internal:5000

VOLUME ["/data"]
EXPOSE 4401

CMD ["/app/ytjam-server"]
