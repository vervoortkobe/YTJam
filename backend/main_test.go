package main

import "testing"

func TestPortFromPublicURL(t *testing.T) {
	cases := []struct {
		name, raw, fallback, want string
	}{
		{"loopback http port", "http://localhost:5501", "4401", "5501"},
		{"loopback 127 port with slash", "http://127.0.0.1:4401/", "4402", "4401"},
		{"loopback http default port", "http://localhost", "4401", "80"},
		{"loopback https default port", "https://localhost", "4401", "443"},
		{"public domain keeps fallback", "https://api.example.com", "4401", "4401"},
		{"public domain with port keeps fallback", "https://api.example.com:8443", "4401", "4401"},
		{"empty", "", "4401", "4401"},
		{"invalid", "not a url", "4401", "4401"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := portFromPublicURL(tc.raw, tc.fallback); got != tc.want {
				t.Fatalf("portFromPublicURL(%q, %q) = %q, want %q", tc.raw, tc.fallback, got, tc.want)
			}
		})
	}
}

func TestNormalizeOrigins(t *testing.T) {
	cases := []struct {
		name, raw, want string
	}{
		{"origin with trailing slash", "http://localhost:4400/", "http://localhost:4400"},
		{"origin with path", "https://jam.example.com/app/", "https://jam.example.com"},
		{"comma separated trimmed", "https://jam.example.com/, https://www.jam.example.com/path", "https://jam.example.com,https://www.jam.example.com"},
		{"wildcard", "*", "*"},
		{"empty falls back to wildcard", "", "*"},
		{"wildcard wins in a list", "https://jam.example.com, *", "*"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := normalizeOrigins(tc.raw); got != tc.want {
				t.Fatalf("normalizeOrigins(%q) = %q, want %q", tc.raw, got, tc.want)
			}
		})
	}
}

func TestSpotterfyURLFromEnv(t *testing.T) {
	t.Run("default", func(t *testing.T) {
		t.Setenv("SPOTTERFY_API_URL", "")
		t.Setenv("SPOTIFY_API_URL", "")
		if got := spotterfyURLFromEnv(); got != "http://localhost:5000" {
			t.Fatalf("got %q, want default", got)
		}
	})
	t.Run("canonical wins", func(t *testing.T) {
		t.Setenv("SPOTTERFY_API_URL", "http://localhost:5010")
		t.Setenv("SPOTIFY_API_URL", "http://localhost:5011")
		if got := spotterfyURLFromEnv(); got != "http://localhost:5010" {
			t.Fatalf("got %q, want canonical SPOTTERFY_API_URL", got)
		}
	})
	t.Run("legacy alias", func(t *testing.T) {
		t.Setenv("SPOTTERFY_API_URL", "")
		t.Setenv("SPOTIFY_API_URL", "http://localhost:5011")
		if got := spotterfyURLFromEnv(); got != "http://localhost:5011" {
			t.Fatalf("got %q, want SPOTIFY_API_URL alias", got)
		}
	})
}

func TestLoopbackToHostGateway(t *testing.T) {
	cases := []struct {
		name     string
		raw      string
		inDocker bool
		want     string
	}{
		{"outside docker unchanged", "http://localhost:5000", false, "http://localhost:5000"},
		{"docker localhost rewritten", "http://localhost:5000", true, "http://host.docker.internal:5000"},
		{"docker 127 rewritten", "http://127.0.0.1:5000", true, "http://host.docker.internal:5000"},
		{"docker public upstream unchanged", "https://music.example.com:8443", true, "https://music.example.com:8443"},
		{"docker host gateway already set", "http://host.docker.internal:5000", true, "http://host.docker.internal:5000"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := loopbackToHostGateway(tc.raw, tc.inDocker); got != tc.want {
				t.Fatalf("loopbackToHostGateway(%q, %v) = %q, want %q", tc.raw, tc.inDocker, got, tc.want)
			}
		})
	}
}
