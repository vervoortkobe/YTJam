package main

import (
	"context"
	"errors"
	"io"
	"log"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/gofiber/fiber/v2"
)

type Handlers struct {
	store   *Store
	spotify *SpotifyClient
	jobs    *ResolveJobs
}

func (h *Handlers) Health(c *fiber.Ctx) error {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	out := fiber.Map{"ok": true, "spotify": fiber.Map{"ok": true}}
	if err := h.spotify.Health(ctx); err != nil {
		out["spotify"] = fiber.Map{"ok": false, "error": err.Error()}
	}
	return c.JSON(out)
}

// ---- Jams ----

func (h *Handlers) CreateJam(c *fiber.Ctx) error {
	code, err := h.store.CreateJam()
	if err != nil {
		return fail(c, err)
	}
	return c.Status(fiber.StatusCreated).JSON(fiber.Map{"code": code})
}

func jamCode(c *fiber.Ctx) string {
	return strings.ToLower(strings.TrimSpace(c.Params("code")))
}

func (h *Handlers) GetJam(c *fiber.Ctx) error {
	st, err := h.store.GetJam(jamCode(c))
	if err != nil {
		return fail(c, err)
	}
	c.Set(fiber.HeaderCacheControl, "no-store")
	return c.JSON(st)
}

// ---- Tracks ----

type addTracksRequest struct {
	TrackInput
	Tracks []TrackInput `json:"tracks"`
}

func (h *Handlers) AddTracks(c *fiber.Ctx) error {
	var req addTracksRequest
	if err := c.BodyParser(&req); err != nil {
		return fail(c, errBadRequest("Invalid request body"))
	}
	inputs := req.Tracks
	if len(inputs) == 0 {
		inputs = []TrackInput{req.TrackInput}
	}
	st, err := h.store.AddTracks(jamCode(c), inputs)
	if err != nil {
		return fail(c, err)
	}
	return c.JSON(st)
}

func trackID(c *fiber.Ctx) (int64, error) {
	id, err := strconv.ParseInt(c.Params("id"), 10, 64)
	if err != nil || id <= 0 {
		return 0, errNotFound("Song not found")
	}
	return id, nil
}

func (h *Handlers) UpdateTrack(c *fiber.Ctx) error {
	id, err := trackID(c)
	if err != nil {
		return fail(c, err)
	}
	var patch TrackPatch
	if err := c.BodyParser(&patch); err != nil {
		return fail(c, errBadRequest("Invalid request body"))
	}
	st, err := h.store.UpdateTrack(jamCode(c), id, patch)
	if err != nil {
		return fail(c, err)
	}
	return c.JSON(st)
}

func (h *Handlers) DeleteTrack(c *fiber.Ctx) error {
	id, err := trackID(c)
	if err != nil {
		return fail(c, err)
	}
	st, err := h.store.DeleteTrack(jamCode(c), id)
	if err != nil {
		return fail(c, err)
	}
	return c.JSON(st)
}

type reorderRequest struct {
	IDs []int64 `json:"ids"`
}

func (h *Handlers) Reorder(c *fiber.Ctx) error {
	var req reorderRequest
	if err := c.BodyParser(&req); err != nil {
		return fail(c, errBadRequest("Invalid request body"))
	}
	st, err := h.store.Reorder(jamCode(c), req.IDs)
	if err != nil {
		return fail(c, err)
	}
	return c.JSON(st)
}

// ---- Playback ----

type playbackRequest struct {
	Action     string `json:"action"`
	TrackID    *int64 `json:"trackId"`
	PositionMs *int64 `json:"positionMs"`
}

func (h *Handlers) Playback(c *fiber.Ctx) error {
	var req playbackRequest
	if err := c.BodyParser(&req); err != nil {
		return fail(c, errBadRequest("Invalid request body"))
	}
	code := jamCode(c)
	var (
		st  *JamState
		err error
	)
	switch req.Action {
	case "play":
		if req.TrackID == nil {
			err = errBadRequest("trackId is required for play")
			break
		}
		st, err = h.store.PlayTrack(code, *req.TrackID)
	case "pause":
		st, err = h.store.Pause(code)
	case "resume":
		st, err = h.store.Resume(code)
	case "next":
		st, err = h.store.Next(code, req.TrackID)
	case "prev":
		st, err = h.store.Prev(code)
	case "seek":
		if req.PositionMs == nil {
			err = errBadRequest("positionMs is required for seek")
			break
		}
		st, err = h.store.Seek(code, *req.PositionMs)
	default:
		err = errBadRequest("Unknown playback action")
	}
	if err != nil {
		return fail(c, err)
	}
	return c.JSON(st)
}

// ---- Music service proxies ----

func (h *Handlers) Search(c *fiber.Ctx) error {
	q := strings.TrimSpace(c.Query("q"))
	if q == "" {
		return fail(c, errBadRequest("Type something to search for"))
	}
	limit, _ := strconv.Atoi(c.Query("limit", "12"))
	if limit <= 0 || limit > 20 {
		limit = 12
	}
	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
	defer cancel()
	tracks, err := h.spotify.Search(ctx, q, limit)
	if err != nil {
		return fail(c, err)
	}
	return c.JSON(fiber.Map{"tracks": tracks})
}

type resolveRequest struct {
	URL string `json:"url"`
}

func (h *Handlers) StartResolve(c *fiber.Ctx) error {
	var req resolveRequest
	if err := c.BodyParser(&req); err != nil {
		return fail(c, errBadRequest("Invalid request body"))
	}
	job, err := h.jobs.Start(req.URL)
	if err != nil {
		return fail(c, err)
	}
	return c.Status(fiber.StatusAccepted).JSON(job)
}

func (h *Handlers) GetResolve(c *fiber.Ctx) error {
	job, ok := h.jobs.Get(c.Params("id"))
	if !ok {
		return fail(c, errNotFound("That lookup has expired — try again"))
	}
	c.Set(fiber.HeaderCacheControl, "no-store")
	return c.JSON(job)
}

// ResolveSourceURL looks up a replacement YouTube link for a song (used when
// the wrong source video was picked).
func (h *Handlers) ResolveSourceURL(c *fiber.Ctx) error {
	var req resolveRequest
	if err := c.BodyParser(&req); err != nil {
		return fail(c, errBadRequest("Invalid request body"))
	}
	link, ok := isYouTubeLink(req.URL)
	if !ok {
		return fail(c, errBadRequest("Source must be a YouTube link (youtube.com or youtu.be)"))
	}
	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
	defer cancel()
	meta, err := h.spotify.ResolveYouTube(ctx, link)
	if err != nil {
		return fail(c, err)
	}
	if meta.VideoID == "" && meta.Title == "" {
		return fail(c, &upstreamError{Status: 400, Message: "Could not read that YouTube link"})
	}
	src := link
	if meta.VideoID != "" {
		src = "https://www.youtube.com/watch?v=" + meta.VideoID
	}
	return c.JSON(fiber.Map{
		"title":      meta.Title,
		"artists":    meta.Channel,
		"cover":      meta.Thumbnail,
		"durationMs": meta.Duration * 1000,
		"sourceUrl":  src,
	})
}

// Stream proxies audio from the music service, preserving Range requests so
// browsers can seek inside songs.
func (h *Handlers) Stream(c *fiber.Ctx) error {
	sourceURL := strings.TrimSpace(c.Query("source_url"))
	if sourceURL == "" {
		return fail(c, errBadRequest("Missing source_url"))
	}
	if !strings.HasPrefix(sourceURL, "http://") && !strings.HasPrefix(sourceURL, "https://") {
		return fail(c, errBadRequest("Invalid source_url"))
	}
	method := http.MethodGet
	if c.Method() == fiber.MethodHead {
		method = http.MethodHead
	}
	resp, err := h.spotify.OpenStream(context.Background(), method, sourceURL, c.Get(fiber.HeaderRange))
	if err != nil {
		return fail(c, &upstreamError{Status: 502, Message: "Could not reach the music service"})
	}
	if resp.StatusCode >= 400 {
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
		resp.Body.Close()
		msg := upstreamMessage(resp.StatusCode, raw)
		status := resp.StatusCode
		if status == 401 || status == 403 {
			status = 502
		}
		return c.Status(status).JSON(fiber.Map{"error": msg})
	}

	for _, k := range []string{"Content-Type", "Content-Range", "Accept-Ranges", "Content-Disposition"} {
		if v := resp.Header.Get(k); v != "" {
			c.Set(k, v)
		}
	}
	// If we let the browser cache ranges, seeking back is cheap and we make
	// fewer requests against the rate-limited upstream stream endpoint.
	if cc := resp.Header.Get("Cache-Control"); cc != "" {
		c.Set(fiber.HeaderCacheControl, cc)
	}
	c.Status(resp.StatusCode)
	if method == http.MethodHead {
		resp.Body.Close()
		return nil
	}
	// fasthttp closes the reader (it is an io.Closer) once the response is sent.
	if cl := resp.ContentLength; cl >= 0 {
		return c.SendStream(resp.Body, int(cl))
	}
	return c.SendStream(resp.Body)
}

// ---- errors ----

func fail(c *fiber.Ctx, err error) error {
	var ae *apiError
	if errors.As(err, &ae) {
		return c.Status(ae.Status).JSON(fiber.Map{"error": ae.Message})
	}
	var ue *upstreamError
	if errors.As(err, &ue) {
		status := http.StatusBadGateway
		msg := ue.Message
		switch ue.Status {
		case 400, 404, 409, 422, 429:
			status = ue.Status
		case 401, 403:
			msg = "Music service rejected the request — check SPOTTERFY_API_KEY"
		case 504:
			status = http.StatusGatewayTimeout
		}
		return c.Status(status).JSON(fiber.Map{"error": msg})
	}
	log.Printf("internal error: %v", err)
	return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Something went wrong on the server"})
}
