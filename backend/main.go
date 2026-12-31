package main

import (
	"log"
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

func main() {
	port := env("PORT", "4401")
	dbPath := env("DB_PATH", "./data/ytjam.db")
	spotifyURL := env("SPOTIFY_API_URL", "http://localhost:5000")
	apiKey := os.Getenv("SPOTTERFY_API_KEY")
	if apiKey == "" {
		apiKey = os.Getenv("APP_API_KEY")
	}
	if apiKey == "" {
		apiKey = os.Getenv("API_KEY")
	}
	frontendURL := env("FRONTEND_URL", "*")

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

	allowOrigins := "*"
	if frontendURL != "" && frontendURL != "*" {
		// Allow the configured frontend plus any comma-separated extras.
		allowOrigins = frontendURL
	}
	app.Use(cors.New(cors.Config{
		AllowOrigins:  allowOrigins,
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

	log.Printf("ytjam backend listening on :%s (db=%s, music service=%s)", port, dbPath, spotifyURL)
	if err := app.Listen("0.0.0.0:" + port); err != nil {
		log.Fatalf("server error: %v", err)
	}
}
