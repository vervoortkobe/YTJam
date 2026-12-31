package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"
)

type ResolveProgress struct {
	Total     int    `json:"total"`
	Completed int    `json:"completed"`
	Stage     string `json:"stage"`
}

type ResolveResult struct {
	PlaylistName string         `json:"playlistName"`
	Tracks       []TrackPayload `json:"tracks"`
}

type ResolveJob struct {
	ID        string          `json:"id"`
	Status    string          `json:"status"` // pending | done | error
	Progress  ResolveProgress `json:"progress"`
	Result    *ResolveResult  `json:"result"`
	Error     string          `json:"error"`
	CreatedAt time.Time       `json:"-"`
}

// ResolveJobs runs "add by link" lookups asynchronously so the browser can show
// live progress while playlists are being fetched.
type ResolveJobs struct {
	mu      sync.Mutex
	jobs    map[string]*ResolveJob
	spotify *SpotifyClient
}

func NewResolveJobs(spotify *SpotifyClient) *ResolveJobs {
	return &ResolveJobs{jobs: map[string]*ResolveJob{}, spotify: spotify}
}

func newJobID() string {
	b := make([]byte, 12)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func (m *ResolveJobs) pruneLocked() {
	cutoff := time.Now().Add(-20 * time.Minute)
	for id, j := range m.jobs {
		if j.CreatedAt.Before(cutoff) {
			delete(m.jobs, id)
		}
	}
}

func (m *ResolveJobs) Start(link string) (*ResolveJob, error) {
	normalized, kind, err := classifyLink(link)
	if err != nil {
		return nil, err
	}
	now := time.Now()
	job := &ResolveJob{
		ID:        newJobID(),
		Status:    "pending",
		Progress:  ResolveProgress{Stage: "Starting…"},
		CreatedAt: now,
	}
	m.mu.Lock()
	m.pruneLocked()
	m.jobs[job.ID] = job
	m.mu.Unlock()

	go m.run(job.ID, normalized, kind)
	return m.snapshot(job.ID), nil
}

func (m *ResolveJobs) Get(id string) (*ResolveJob, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.jobs[id]; !ok {
		return nil, false
	}
	return m.snapshotLocked(id), true
}

func (m *ResolveJobs) snapshot(id string) *ResolveJob {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.snapshotLocked(id)
}

func (m *ResolveJobs) snapshotLocked(id string) *ResolveJob {
	j := m.jobs[id]
	if j == nil {
		return nil
	}
	cp := *j
	if j.Result != nil {
		r := *j.Result
		r.Tracks = append([]TrackPayload(nil), j.Result.Tracks...)
		cp.Result = &r
	}
	return &cp
}

func (m *ResolveJobs) update(id string, fn func(j *ResolveJob)) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if j := m.jobs[id]; j != nil {
		fn(j)
	}
}

func (m *ResolveJobs) run(id, link string, kind linkKind) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()

	fail := func(err error) {
		msg := "Could not fetch that link"
		var ue *upstreamError
		var ae *apiError
		switch {
		case errors.As(err, &ue):
			msg = ue.Message
		case errors.As(err, &ae):
			msg = ae.Message
		case errors.Is(err, context.DeadlineExceeded):
			msg = "Timed out while fetching that link"
		}
		m.update(id, func(j *ResolveJob) {
			j.Status = "error"
			j.Error = msg
		})
	}

	if kind == linkSingleYouTube {
		m.update(id, func(j *ResolveJob) { j.Progress.Stage = "Looking up video…" })
		meta, err := m.spotify.ResolveYouTube(ctx, link)
		if err != nil {
			fail(err)
			return
		}
		src := "https://www.youtube.com/watch?v=" + meta.VideoID
		if meta.VideoID == "" {
			src = link
		}
		track := TrackPayload{
			ID:         "yt_" + meta.VideoID,
			Title:      meta.Title,
			Artists:    meta.Channel,
			Cover:      meta.Thumbnail,
			SourceURL:  src,
			DurationMs: meta.Duration * 1000,
		}
		name := meta.Title
		if name == "" {
			name = "YouTube video"
		}
		m.update(id, func(j *ResolveJob) {
			j.Status = "done"
			j.Progress.Stage = "Done"
			j.Result = &ResolveResult{PlaylistName: name, Tracks: []TrackPayload{track}}
		})
		return
	}

	res, err := m.spotify.Scrape(ctx, link, func(p ScrapeProgress) {
		m.update(id, func(j *ResolveJob) {
			j.Progress.Total = p.Total
			j.Progress.Completed = p.Completed
			if p.Total > 0 {
				j.Progress.Stage = "Fetching songs…"
			} else {
				j.Progress.Stage = "Reading playlist…"
			}
		})
	})
	if err != nil {
		fail(err)
		return
	}
	tracks := make([]TrackPayload, 0, len(res.Tracks))
	for _, t := range res.Tracks {
		if strings.TrimSpace(t.SourceURL) == "" {
			continue
		}
		if strings.TrimSpace(t.Title) == "" {
			t.Title = "Unknown title"
		}
		tracks = append(tracks, t)
	}
	name := strings.TrimSpace(res.PlaylistName)
	if name == "" {
		name = "Playlist"
	}
	m.update(id, func(j *ResolveJob) {
		j.Status = "done"
		j.Progress.Stage = "Done"
		j.Result = &ResolveResult{PlaylistName: name, Tracks: tracks}
	})
}

type linkKind int

const (
	linkSingleYouTube linkKind = iota
	linkScrape
)

var (
	ytSingleRe = regexp.MustCompile(`(?:youtube\.com/watch\?.*v=|youtu\.be/|music\.youtube\.com/watch\?.*v=|youtube\.com/shorts/)([A-Za-z0-9_-]{11})`)
	ytHostRe   = regexp.MustCompile(`(^|\.)(youtube\.com|youtu\.be)$`)
)

var allowedLinkHosts = []string{
	"youtube.com", "youtu.be",
	"spotify.com", "spoti.fi", "spotify.link", "spotify.app.link",
	"soundcloud.com", "snd.sc", "soundcloud.app.goo.gl",
}

func hostAllowed(host string) bool {
	host = strings.ToLower(host)
	for _, suffix := range allowedLinkHosts {
		if host == suffix || strings.HasSuffix(host, "."+suffix) {
			return true
		}
	}
	return false
}

// classifyLink normalises user input and decides whether it is a single
// YouTube video (fast resolve) or something that should go through the scraper.
func classifyLink(raw string) (string, linkKind, error) {
	link := strings.TrimSpace(raw)
	link = strings.Trim(link, "<>\"'")
	if link == "" {
		return "", linkScrape, errBadRequest("Paste a Spotify, YouTube or SoundCloud link")
	}
	if len(link) > 2000 {
		return "", linkScrape, errBadRequest("That link is too long")
	}
	if !strings.Contains(link, "://") {
		link = "https://" + link
	}
	parsed, err := url.Parse(link)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return "", linkScrape, errBadRequest("That doesn't look like a valid link")
	}
	if !hostAllowed(parsed.Hostname()) {
		return "", linkScrape, errBadRequest("Unsupported link — paste a Spotify, YouTube or SoundCloud URL")
	}
	if ytHostRe.MatchString(strings.ToLower(parsed.Hostname())) && ytSingleRe.MatchString(link) {
		return link, linkSingleYouTube, nil
	}
	return link, linkScrape, nil
}

// isYouTubeLink reports whether raw is a YouTube URL that the single-video
// resolver can look up (used when editing a song's source URL).
func isYouTubeLink(raw string) (string, bool) {
	link := strings.TrimSpace(raw)
	if link == "" || len(link) > 2000 {
		return "", false
	}
	if !strings.Contains(link, "://") {
		link = "https://" + link
	}
	parsed, err := url.Parse(link)
	if err != nil || parsed.Host == "" {
		return "", false
	}
	host := strings.ToLower(parsed.Hostname())
	if !ytHostRe.MatchString(host) {
		return "", false
	}
	return link, true
}
