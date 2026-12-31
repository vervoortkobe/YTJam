package main

import (
	"database/sql"
	"path/filepath"
	"testing"

	_ "github.com/mattn/go-sqlite3"
)

const legacyJamsDDL = `CREATE TABLE jams (
    code TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    rev INTEGER NOT NULL DEFAULT 1,
    current_track_id INTEGER,
    is_playing INTEGER NOT NULL DEFAULT 0,
    position_ms INTEGER NOT NULL DEFAULT 0,
    state_updated_at INTEGER NOT NULL DEFAULT 0
)`

const legacyTracksDDL = `CREATE TABLE tracks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    jam_code TEXT NOT NULL REFERENCES jams(code) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    title TEXT NOT NULL,
    artists TEXT NOT NULL DEFAULT '',
    album TEXT NOT NULL DEFAULT '',
    cover TEXT NOT NULL DEFAULT '',
    source_url TEXT NOT NULL,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    played INTEGER NOT NULL DEFAULT 0,
    added_at INTEGER NOT NULL
)`

func TestOpenStoreFreshRoundTrip(t *testing.T) {
	path := filepath.Join(t.TempDir(), "fresh.db")
	s, err := OpenStore(path)
	if err != nil {
		t.Fatalf("open: %v", err)
	}

	code, err := s.CreateJam()
	if err != nil {
		t.Fatalf("create jam: %v", err)
	}
	st, err := s.AddTracks(code, []TrackInput{
		{Title: "One", Artists: "A", SourceURL: "https://youtu.be/aaaaaaaaaaa", DurationMs: 1000},
		{Title: "Two", Artists: "B", SourceURL: "https://youtu.be/bbbbbbbbbbb", DurationMs: 2000},
	})
	if err != nil {
		t.Fatalf("add tracks: %v", err)
	}
	if len(st.Tracks) != 2 {
		t.Fatalf("want 2 tracks, got %d", len(st.Tracks))
	}
	if _, err := s.PlayTrack(code, st.Tracks[0].ID); err != nil {
		t.Fatalf("play: %v", err)
	}
	if _, err := s.Seek(code, 400); err != nil {
		t.Fatalf("seek: %v", err)
	}
	if _, err := s.Pause(code); err != nil {
		t.Fatalf("pause: %v", err)
	}
	if err := s.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}

	// Reopen: state must persist and AutoMigrate must be a harmless no-op.
	s, err = OpenStore(path)
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	defer s.Close()
	st, err = s.GetJam(code)
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if st.Playback.TrackID == nil || *st.Playback.TrackID != st.Tracks[0].ID ||
		st.Playback.IsPlaying || st.Playback.PositionMs != 400 || st.Tracks[0].Played {
		t.Fatalf("unexpected playback after reopen: %+v", st.Playback)
	}

	// Sanity-check the SQLite pragmas requested in the DSN.
	var busy, fk int
	var journal string
	if err := s.db.Raw("PRAGMA busy_timeout").Scan(&busy).Error; err != nil {
		t.Fatal(err)
	}
	if err := s.db.Raw("PRAGMA foreign_keys").Scan(&fk).Error; err != nil {
		t.Fatal(err)
	}
	if err := s.db.Raw("PRAGMA journal_mode").Scan(&journal).Error; err != nil {
		t.Fatal(err)
	}
	if busy != 5000 || fk != 1 || journal != "wal" {
		t.Fatalf("pragmas: busy_timeout=%d foreign_keys=%d journal_mode=%q", busy, fk, journal)
	}
}

func TestOpenStoreUpgradesLegacySchema(t *testing.T) {
	path := filepath.Join(t.TempDir(), "legacy.db")
	raw, err := sql.Open("sqlite3", "file:"+path)
	if err != nil {
		t.Fatal(err)
	}
	stmts := []string{
		legacyJamsDDL,
		legacyTracksDDL,
		`CREATE INDEX idx_tracks_jam ON tracks(jam_code, position)`,
		`INSERT INTO jams (code, created_at, rev, current_track_id, is_playing, position_ms, state_updated_at) VALUES ('legacy1', 1700000000000, 7, 2, 1, 45000, 1700000100000)`,
		`INSERT INTO tracks (id, jam_code, position, title, artists, album, cover, source_url, duration_ms, played, added_at) VALUES
			(1, 'legacy1', 0, 'First Song', 'Artist A', 'Album A', 'https://img/1.jpg', 'https://youtu.be/aaaaaaaaaaa', 200000, 1, 1700000001000),
			(2, 'legacy1', 1, 'Second Song', 'Artist B', 'Album B', '', 'https://youtu.be/bbbbbbbbbbb', 210000, 0, 1700000002000),
			(3, 'legacy1', 2, 'Third Song', 'Artist C', '', '', 'https://youtu.be/ccccccccccc', 220000, 0, 1700000003000)`,
	}
	for _, q := range stmts {
		if _, err := raw.Exec(q); err != nil {
			t.Fatalf("legacy exec: %v", err)
		}
	}
	if err := raw.Close(); err != nil {
		t.Fatal(err)
	}

	s, err := OpenStore(path)
	if err != nil {
		t.Fatalf("open legacy: %v", err)
	}
	st, err := s.GetJam("legacy1")
	if err != nil {
		t.Fatalf("get legacy: %v", err)
	}
	if st.Rev != 7 || st.Playback.TrackID == nil || *st.Playback.TrackID != 2 ||
		!st.Playback.IsPlaying || st.Playback.PositionMs != 45000 || st.Playback.UpdatedAt != 1700000100000 {
		t.Fatalf("legacy playback not preserved: %+v", st.Playback)
	}
	if len(st.Tracks) != 3 {
		t.Fatalf("want 3 tracks, got %d", len(st.Tracks))
	}
	want := []Track{
		{ID: 1, Position: 0, Title: "First Song", Artists: "Artist A", Album: "Album A", Cover: "https://img/1.jpg", SourceURL: "https://youtu.be/aaaaaaaaaaa", DurationMs: 200000, Played: true, AddedAt: 1700000001000},
		{ID: 2, Position: 1, Title: "Second Song", Artists: "Artist B", Album: "Album B", SourceURL: "https://youtu.be/bbbbbbbbbbb", DurationMs: 210000, AddedAt: 1700000002000},
		{ID: 3, Position: 2, Title: "Third Song", Artists: "Artist C", SourceURL: "https://youtu.be/ccccccccccc", DurationMs: 220000, AddedAt: 1700000003000},
	}
	for i, w := range want {
		if st.Tracks[i] != w {
			t.Fatalf("track %d: got %+v, want %+v", i, st.Tracks[i], w)
		}
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}

	// Opening again must keep everything and stay quiet.
	s, err = OpenStore(path)
	if err != nil {
		t.Fatalf("reopen legacy: %v", err)
	}
	defer s.Close()
	st2, err := s.GetJam("legacy1")
	if err != nil {
		t.Fatalf("get after reopen: %v", err)
	}
	if len(st2.Tracks) != 3 || st2.Rev != 7 || st2.Tracks[1] != want[1] {
		t.Fatalf("legacy state changed on reopen: %+v", st2)
	}
}
