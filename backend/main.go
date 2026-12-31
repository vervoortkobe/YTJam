package main

import (
	"log"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/gofiber/fiber/v2"
	"github.com/gofiber/fiber/v2/middleware/cors"
)

func env(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

// portFromPublicURL derives a listen port from a loopback service URL so local
// runs follow API_URL / FRONTEND_URL. Public (non-loopback) URLs keep the
// internal default port because they are fronted by a reverse proxy.
func portFromPublicURL(raw, fallback string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return fallback
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return fallback
	}
	switch strings.ToLower(u.Hostname()) {
	case "localhost", "127.0.0.1", "::1", "0.0.0.0":
	default:
		return fallback
	}
	if p := u.Port(); p != "" {
		return p
	}
	if strings.EqualFold(u.Scheme, "https") {
		return "443"
	}
	return "80"
}

// normalizeOrigins trims comma-separated CORS origins and reduces entries to
// their scheme://host origin, so FRONTEND_URL works with a trailing slash or path.
func normalizeOrigins(raw string) string {
	parts := strings.Split(raw, ",")
	origins := make([]string, 0, len(parts))
	for _, part := range parts {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		if part == "*" {
			return "*"
		}
		if u, err := url.Parse(part); err == nil && u.Scheme != "" && u.Host != "" {
			part = u.Scheme + "://" + u.Host
		} else {
			part = strings.TrimRight(part, "/")
		}
		if part != "" {
			origins = append(origins, part)
		}
	}
	if len(origins) == 0 {
		return "*"
	}
	return strings.Join(origins, ",")
}

// spotterfyURLFromEnv resolves the upstream music service base URL. The
// canonical variable is SPOTTERFY_API_URL; SPOTIFY_API_URL is accepted as an alias.
func spotterfyURLFromEnv() string {
	if v := env("SPOTTERFY_API_URL", ""); v != "" {
		return v
	}
	if v := env("SPOTIFY_API_URL", ""); v != "" {
		return v
	}
	return "http://localhost:5000"
}

// loopbackToHostGateway makes a localhost upstream URL usable from inside Docker
// (host.docker.internal is mapped via extra_hosts in docker-compose.yml).
func loopbackToHostGateway(raw string, inDocker bool) string {
	if !inDocker {
		return raw
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return raw
	}
	switch strings.ToLower(u.Hostname()) {
	case "localhost", "127.0.0.1", "::1":
		if p := u.Port(); p != "" {
			u.Host = "host.docker.internal:" + p
		} else {
			u.Host = "host.docker.internal"
		}
		return u.String()
	}
	return raw
}

func main() {
	portEnv := env("PORT", "")
	urlPort := portFromPublicURL(env("API_URL", ""), "")
	port := portEnv
	if port == "" {
		port = urlPort
	}
	if port == "" {
		port = "4401"
	}
	if portEnv != "" && urlPort != "" && urlPort != portEnv {
		log.Printf("warning: API_URL uses port %s but the backend listens on %s; run `bun run up` so Docker publishes the URL port", urlPort, portEnv)
	}

	dbPath := env("DB_PATH", "./data/ytjam.db")
	inDocker := env("IN_DOCKER", "") == "1"
	spotifyURL := loopbackToHostGateway(spotterfyURLFromEnv(), inDocker)
	apiKey := os.Getenv("SPOTTERFY_API_KEY")
	if apiKey == "" {
		apiKey = os.Getenv("APP_API_KEY")
	}
	if apiKey == "" {
		apiKey = os.Getenv("API_KEY")
	}
	frontendURL := normalizeOrigins(env("FRONTEND_URL", "*"))

	if dir := filepath.Dir(dbPath); dir != "." && dir != "" {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			log.Fatalf("could not create database directory %s: %v", dir, err)
		}
	}
	store, err := OpenStore(dbPath)
	if err != nil {
		log.Fatalf("could not open database %s: %v", dbPath, err)
	}
	defer store.Close()

	spotify := NewSpotifyClient(spotifyURL, apiKey)
	h := &Handlers{
		store:   store,
		spotify: spotify,
		jobs:    NewResolveJobs(spotify),
	}

	app := fiber.New(fiber.Config{
		AppName:               "ytjam-backend",
		DisableStartupMessage: true,
		BodyLimit:             2 * 1024 * 1024,
		ReadTimeout:           30 * time.Second,
		ErrorHandler: func(c *fiber.Ctx, err error) error {
			code := fiber.StatusInternalServerError
			msg := "Something went wrong on the server"
			if fe, ok := err.(*fiber.Error); ok {
				code = fe.Code
				msg = fe.Message
			}
			if code == fiber.StatusNotFound {
				msg = "Not found"
			}
			return c.Status(code).JSON(fiber.Map{"error": msg})
		},
	})

	app.Use(cors.New(cors.Config{
		AllowOrigins:  frontendURL,
		AllowMethods:  "GET,HEAD,POST,PATCH,DELETE,OPTIONS",
		AllowHeaders:  "Content-Type, Range",
		ExposeHeaders: "Content-Range, Content-Length, Accept-Ranges",
	}))

	// One concise log line for state-changing calls (GET polling stays quiet).
	app.Use(func(c *fiber.Ctx) error {
		start := time.Now()
		err := c.Next()
		m := c.Method()
		if m != fiber.MethodGet && m != fiber.MethodHead && m != fiber.MethodOptions {
			log.Printf("%s %s -> %d (%dms)", m, c.Path(), c.Response().StatusCode(), time.Since(start).Milliseconds())
		}
		return err
	})

	api := app.Group("/api")
	api.Get("/health", h.Health)
	api.Post("/jams", h.CreateJam)
	api.Get("/jams/:code", h.GetJam)
	api.Post("/jams/:code/tracks", h.AddTracks)
	api.Patch("/jams/:code/tracks/:id", h.UpdateTrack)
	api.Delete("/jams/:code/tracks/:id", h.DeleteTrack)
	api.Post("/jams/:code/reorder", h.Reorder)
	api.Post("/jams/:code/playback", h.Playback)
	api.Get("/search", h.Search)
	api.Post("/resolve", h.StartResolve)
	api.Get("/resolve/:id", h.GetResolve)
	api.Post("/resolve-url", h.ResolveSourceURL)
	api.Get("/stream", h.Stream)
	api.Head("/stream", h.Stream)
	api.All("/*", func(c *fiber.Ctx) error {
		return c.Status(fiber.StatusNotFound).JSON(fiber.Map{"error": "Not found"})
	})

	log.Printf("ytjam backend listening on :%s (db=%s, music service=%s, cors=%s)", port, dbPath, spotifyURL, frontendURL)
	if err := app.Listen("0.0.0.0:" + port); err != nil {
		log.Fatalf("server error: %v", err)
	}
}
