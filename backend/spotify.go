package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// TrackPayload mirrors the track shape returned by the spotify-downloader backend.
type TrackPayload struct {
	ID           string `json:"id"`
	Title        string `json:"title"`
	Artists      string `json:"artists"`
	Album        string `json:"album"`
	Cover        string `json:"cover"`
	ReleaseDate  string `json:"releaseDate"`
	DownloadLink string `json:"downloadLink"`
	SourceURL    string `json:"sourceUrl"`
	DurationMs   int64  `json:"durationMs"`
}

type ResolvedMeta struct {
	Title     string `json:"title"`
	Thumbnail string `json:"thumbnail"`
	Duration  int64  `json:"duration"` // seconds
	VideoID   string `json:"videoId"`
	Channel   string `json:"channel"`
}

type ScrapeProgress struct {
	Total     int    `json:"total"`
	Completed int    `json:"completed"`
	Status    string `json:"status"`
}

type ScrapeResult struct {
	PlaylistName string         `json:"playlistName"`
	Tracks       []TrackPayload `json:"tracks"`
	CanonicalURL string         `json:"canonicalUrl"`
	Error        string         `json:"error"`
}

// SpotifyClient talks to the existing spotify-downloader backend.
type SpotifyClient struct {
	baseURL      string
	apiKey       string
	http         *http.Client
	streamClient *http.Client
}

func NewSpotifyClient(baseURL, apiKey string) *SpotifyClient {
	baseURL = strings.TrimRight(strings.TrimSpace(baseURL), "/")
	baseURL = strings.TrimSuffix(baseURL, "/api")
	transport := &http.Transport{
		Proxy:                 http.ProxyFromEnvironment,
		MaxIdleConns:          64,
		MaxIdleConnsPerHost:   32,
		IdleConnTimeout:       90 * time.Second,
		ResponseHeaderTimeout: 90 * time.Second,
	}
	return &SpotifyClient{
		baseURL: baseURL,
		apiKey:  apiKey,
		http: &http.Client{
			Timeout:   45 * time.Second,
			Transport: transport,
		},
		streamClient: &http.Client{
			Transport: transport,
		},
	}
}

type upstreamError struct {
	Status  int
	Message string
}

func (e *upstreamError) Error() string { return e.Message }

func (s *SpotifyClient) newRequest(ctx context.Context, method, path string, body any) (*http.Request, error) {
	var reader io.Reader
	if body != nil {
		buf, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}
		reader = bytes.NewReader(buf)
	}
	req, err := http.NewRequestWithContext(ctx, method, s.baseURL+path, reader)
	if err != nil {
		return nil, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if s.apiKey != "" {
		req.Header.Set("X-Spotterfy-Key", s.apiKey)
	}
	return req, nil
}

func upstreamMessage(status int, raw []byte) string {
	var body struct {
		Error   string `json:"error"`
		Message string `json:"message"`
	}
	if json.Unmarshal(raw, &body) == nil {
		if body.Error != "" {
			return body.Error
		}
		if body.Message != "" {
			return body.Message
		}
	}
	text := strings.TrimSpace(string(raw))
	if len(text) > 200 {
		text = text[:200]
	}
	if text == "" {
		return fmt.Sprintf("music service returned HTTP %d", status)
	}
	return text
}

func (s *SpotifyClient) doJSON(ctx context.Context, method, path string, body any, out any) error {
	req, err := s.newRequest(ctx, method, path, body)
	if err != nil {
		return err
	}
	resp, err := s.http.Do(req)
	if err != nil {
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			return &upstreamError{Status: 504, Message: "The music service took too long to respond"}
		}
		return &upstreamError{Status: 502, Message: "Could not reach the music service"}
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if err != nil {
		return &upstreamError{Status: 502, Message: "Lost connection to the music service"}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return &upstreamError{Status: resp.StatusCode, Message: upstreamMessage(resp.StatusCode, raw)}
	}
	if out != nil {
		if err := json.Unmarshal(raw, out); err != nil {
			return &upstreamError{Status: 502, Message: "Unexpected response from the music service"}
		}
	}
	return nil
}

func (s *SpotifyClient) Health(ctx context.Context) error {
	var out struct {
		Online bool `json:"online"`
	}
	return s.doJSON(ctx, http.MethodGet, "/api/health", nil, &out)
}

func (s *SpotifyClient) Search(ctx context.Context, query string, limit int) ([]TrackPayload, error) {
	if limit <= 0 || limit > 30 {
		limit = 12
	}
	path := "/api/search-tracks?q=" + url.QueryEscape(query) + "&limit=" + strconv.Itoa(limit)
	var out struct {
		Tracks []TrackPayload `json:"tracks"`
	}
	if err := s.doJSON(ctx, http.MethodGet, path, nil, &out); err != nil {
		return nil, err
	}
	if out.Tracks == nil {
		out.Tracks = []TrackPayload{}
	}
	return out.Tracks, nil
}

func (s *SpotifyClient) ResolveYouTube(ctx context.Context, youtubeURL string) (*ResolvedMeta, error) {
	var out ResolvedMeta
	if err := s.doJSON(ctx, http.MethodPost, "/api/resolve-youtube-url", map[string]string{"youtubeUrl": youtubeURL}, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (s *SpotifyClient) scrapeProgress(ctx context.Context, jobID string) (*ScrapeProgress, error) {
	var out ScrapeProgress
	if err := s.doJSON(ctx, http.MethodGet, "/api/scrape-progress/"+url.PathEscape(jobID), nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// Scrape starts a scrape job on the spotify-downloader backend and polls it
// until it completes. onProgress is called whenever the upstream counter moves.
func (s *SpotifyClient) Scrape(ctx context.Context, link string, onProgress func(ScrapeProgress)) (*ScrapeResult, error) {
	var start struct {
		JobID string `json:"jobId"`
	}
	if err := s.doJSON(ctx, http.MethodPost, "/api/scrape-playlist", map[string]string{
		"playlistUrl": link,
		"service":     "auto",
	}, &start); err != nil {
		return nil, err
	}
	if start.JobID == "" {
		return nil, &upstreamError{Status: 502, Message: "The music service did not return a job id"}
	}

	last := ScrapeProgress{}
	if onProgress != nil {
		onProgress(last)
	}
	ticker := time.NewTicker(500 * time.Millisecond)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return nil, &upstreamError{Status: 504, Message: "Timed out while fetching that link"}
		case <-ticker.C:
		}

		prog, err := s.scrapeProgress(ctx, start.JobID)
		if err != nil {
			var ue *upstreamError
			if errors.As(err, &ue) && ue.Status == 404 {
				// The job may not be registered yet for a split second, or the
				// upstream backend restarted. Keep trying briefly.
				if ctx.Err() != nil {
					return nil, &upstreamError{Status: 504, Message: "Timed out while fetching that link"}
				}
				continue
			}
			if errors.As(err, &ue) && ue.Status == 429 {
				continue
			}
			return nil, err
		}
		if prog.Status != last.Status || prog.Completed != last.Completed || prog.Total != last.Total {
			last = *prog
			if onProgress != nil {
				onProgress(last)
			}
		}

		switch prog.Status {
		case "complete":
			var result ScrapeResult
			if err := s.doJSON(ctx, http.MethodGet, "/api/scrape-result/"+url.PathEscape(start.JobID), nil, &result); err != nil {
				// Result is published just before the status flips; a 404 here
				// is a tiny race, so retry once.
				if ue, ok := err.(*upstreamError); ok && ue.Status == 404 {
					time.Sleep(250 * time.Millisecond)
					if err2 := s.doJSON(ctx, http.MethodGet, "/api/scrape-result/"+url.PathEscape(start.JobID), nil, &result); err2 != nil {
						return nil, err2
					}
				} else {
					return nil, err
				}
			}
			if result.Error != "" {
				return nil, &upstreamError{Status: 400, Message: result.Error}
			}
			if result.Tracks == nil {
				result.Tracks = []TrackPayload{}
			}
			return &result, nil

		case "error":
			msg := "Could not fetch that link"
			var errRes struct {
				Error string `json:"error"`
			}
			if e := s.doJSON(ctx, http.MethodGet, "/api/scrape-result/"+url.PathEscape(start.JobID), nil, &errRes); e == nil && errRes.Error != "" {
				msg = errRes.Error
			}
			return nil, &upstreamError{Status: 400, Message: msg}
		}
	}
}

// OpenStream opens a (possibly ranged) audio stream from the music service.
// The caller owns resp.Body.
func (s *SpotifyClient) OpenStream(ctx context.Context, method, sourceURL, rangeHeader string) (*http.Response, error) {
	target := s.baseURL + "/api/stream?source_url=" + url.QueryEscape(sourceURL)
	req, err := http.NewRequestWithContext(ctx, method, target, nil)
	if err != nil {
		return nil, err
	}
	if rangeHeader != "" {
		req.Header.Set("Range", rangeHeader)
	}
	return s.streamClient.Do(req)
}
