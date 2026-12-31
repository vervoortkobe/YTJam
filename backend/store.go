package main

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"math/big"
	"strings"
	"sync"
	"time"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"

	"ytjam/internal/gen"
	"ytjam/internal/model"
)

// apiError is an error that carries the HTTP status and a user-facing message.
type apiError struct {
	Status  int
	Message string
}

func (e *apiError) Error() string { return e.Message }

func errBadRequest(msg string) error { return &apiError{Status: 400, Message: msg} }
func errNotFound(msg string) error   { return &apiError{Status: 404, Message: msg} }
func errConflict(msg string) error   { return &apiError{Status: 409, Message: msg} }

// Track is the JSON shape of a song in a jam state response.
type Track struct {
	ID         int64  `json:"id"`
	Position   int    `json:"position"`
	Title      string `json:"title"`
	Artists    string `json:"artists"`
	Album      string `json:"album"`
	Cover      string `json:"cover"`
	SourceURL  string `json:"sourceUrl"`
	DurationMs int64  `json:"durationMs"`
	Played     bool   `json:"played"`
	AddedAt    int64  `json:"addedAt"`
}

type Playback struct {
	TrackID    *int64 `json:"trackId"`
	IsPlaying  bool   `json:"isPlaying"`
	PositionMs int64  `json:"positionMs"`
	UpdatedAt  int64  `json:"updatedAt"`
}

type JamState struct {
	Code     string   `json:"code"`
	Rev      int64    `json:"rev"`
	Now      int64    `json:"now"`
	Playback Playback `json:"playback"`
	Tracks   []Track  `json:"tracks"`
}

// TrackInput is the payload accepted when adding a song.
type TrackInput struct {
	Title      string `json:"title"`
	Artists    string `json:"artists"`
	Album      string `json:"album"`
	Cover      string `json:"cover"`
	SourceURL  string `json:"sourceUrl"`
	DurationMs int64  `json:"durationMs"`
}

// TrackPatch is the payload accepted when editing a song (nil fields are left untouched).
type TrackPatch struct {
	Title      *string `json:"title"`
	Artists    *string `json:"artists"`
	Album      *string `json:"album"`
	Cover      *string `json:"cover"`
	SourceURL  *string `json:"sourceUrl"`
	DurationMs *int64  `json:"durationMs"`
}

// Store persists jams and their queues in a SQLite file through GORM.
type Store struct {
	db *gorm.DB
	mu sync.Mutex
}

// OpenStore opens (and migrates) the SQLite database file at path.
func OpenStore(path string) (*Store, error) {
	dsn := fmt.Sprintf("file:%s?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=foreign_keys(1)", path)
	db, err := gorm.Open(sqlite.Open(dsn), &gorm.Config{
		// Mutations are logged by the HTTP middleware; keep GORM's SQL log quiet.
		Logger: logger.Default.LogMode(logger.Silent),
		// Tracks are deleted together with their jam in one transaction (see DeleteJam).
		DisableForeignKeyConstraintWhenMigrating: true,
	})
	if err != nil {
		return nil, err
	}
	sqlDB, err := db.DB()
	if err != nil {
		return nil, err
	}
	// A single connection serializes access and keeps the queue prefix invariant safe.
	sqlDB.SetMaxOpenConns(1)
	if err := migrateLegacySchema(db); err != nil {
		sqlDB.Close()
		return nil, err
	}
	if err := db.AutoMigrate(&model.Jam{}, &model.Track{}); err != nil {
		sqlDB.Close()
		return nil, err
	}
	return &Store{db: db}, nil
}

// migrateLegacySchema upgrades database files created by YTJam releases that
// wrote their DDL by hand. Those tables have the same columns, but the SQLite
// driver's schema reader only understands single-line CREATE TABLE statements,
// so AutoMigrate would misread them and try to rebuild the table with a broken
// INSERT. Recreating the tables through GORM and copying the rows keeps
// existing jams and lets AutoMigrate handle future changes normally.
func migrateLegacySchema(db *gorm.DB) error {
	var ddl []string
	if err := db.Raw("SELECT sql FROM sqlite_master WHERE type = 'table' AND name IN ('jams', 'tracks')").Scan(&ddl).Error; err != nil {
		return err
	}
	legacy := false
	for _, s := range ddl {
		if strings.ContainsAny(s, "\r\n") {
			legacy = true
			break
		}
	}
	if !legacy {
		return nil
	}

	// The pragma is a no-op inside a transaction, and the pool has a single
	// connection, so toggling it around the transaction takes effect everywhere.
	if err := db.Exec("PRAGMA foreign_keys = OFF").Error; err != nil {
		return err
	}
	defer db.Exec("PRAGMA foreign_keys = ON")

	return db.Transaction(func(tx *gorm.DB) error {
		var jams, tracks []map[string]any
		if err := tx.Table("jams").Find(&jams).Error; err != nil {
			return err
		}
		if err := tx.Table("tracks").Find(&tracks).Error; err != nil {
			return err
		}
		if err := tx.Migrator().DropTable("tracks", "jams"); err != nil {
			return err
		}
		if err := tx.AutoMigrate(&model.Jam{}, &model.Track{}); err != nil {
			return err
		}
		if len(jams) > 0 {
			if err := tx.Table("jams").Create(&jams).Error; err != nil {
				return err
			}
		}
		if len(tracks) > 0 {
			if err := tx.Table("tracks").Create(&tracks).Error; err != nil {
				return err
			}
		}
		return nil
	})
}

func (s *Store) Close() error {
	sqlDB, err := s.db.DB()
	if err != nil {
		return err
	}
	return sqlDB.Close()
}

func nowMs() int64 { return time.Now().UnixMilli() }

var codeAlphabet = []byte("abcdefghjkmnpqrstuvwxyz23456789")

func randomCode(n int) (string, error) {
	out := make([]byte, n)
	for i := range out {
		v, err := rand.Int(rand.Reader, big.NewInt(int64(len(codeAlphabet))))
		if err != nil {
			return "", err
		}
		out[i] = codeAlphabet[v.Int64()]
	}
	return string(out), nil
}

// transaction runs fn inside a serialized transaction so read-modify-write
// queue updates cannot interleave.
func (s *Store) transaction(fn func(tx *gorm.DB) error) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.db.Transaction(fn)
}

func (s *Store) withTxState(code string, fn func(tx *gorm.DB) error) (*JamState, error) {
	var st *JamState
	err := s.transaction(func(tx *gorm.DB) error {
		if err := fn(tx); err != nil {
			return err
		}
		var err error
		st, err = loadState(tx, code)
		return err
	})
	return st, err
}

func jamByCode(tx *gorm.DB, code string) (model.Jam, error) {
	jam, err := gorm.G[model.Jam](tx).Where(gen.Jam.Code.Eq(code)).First(context.Background())
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return model.Jam{}, errNotFound("Jam not found")
	}
	return jam, err
}

func trackByID(tx *gorm.DB, code string, id int64) (model.Track, error) {
	t, err := gorm.G[model.Track](tx).
		Where(gen.Track.JamCode.Eq(code), gen.Track.ID.Eq(id)).
		First(context.Background())
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return model.Track{}, errNotFound("Song not found")
	}
	return t, err
}

// upcomingQuery selects a jam's unplayed tracks in play order. Add a position
// filter or call First/Find on the result.
func upcomingQuery(tx *gorm.DB, code string) gorm.ChainInterface[model.Track] {
	return gorm.G[model.Track](tx).
		Where(gen.Track.JamCode.Eq(code), gen.Track.Played.Eq(false)).
		Order(gen.Track.Position.Asc()).
		Order(gen.Track.ID.Asc())
}

func loadState(tx *gorm.DB, code string) (*JamState, error) {
	ctx := context.Background()
	jam, err := jamByCode(tx, code)
	if err != nil {
		return nil, err
	}
	tracks, err := gorm.G[model.Track](tx).
		Where(gen.Track.JamCode.Eq(code)).
		Order(gen.Track.Position.Asc()).
		Order(gen.Track.ID.Asc()).
		Find(ctx)
	if err != nil {
		return nil, err
	}

	st := &JamState{
		Code: jam.Code,
		Rev:  jam.Rev,
		Now:  nowMs(),
		Playback: Playback{
			IsPlaying:  jam.IsPlaying,
			PositionMs: jam.PositionMs,
			UpdatedAt:  jam.StateUpdatedAt,
		},
		Tracks: make([]Track, 0, len(tracks)),
	}
	if jam.CurrentTrackID != nil {
		id := *jam.CurrentTrackID
		st.Playback.TrackID = &id
	}
	for _, t := range tracks {
		st.Tracks = append(st.Tracks, Track{
			ID:         t.ID,
			Position:   t.Position,
			Title:      t.Title,
			Artists:    t.Artists,
			Album:      t.Album,
			Cover:      t.Cover,
			SourceURL:  t.SourceURL,
			DurationMs: t.DurationMs,
			Played:     t.Played,
			AddedAt:    t.AddedAt,
		})
	}
	return st, nil
}

func (s *Store) GetJam(code string) (*JamState, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return loadState(s.db, code)
}

var errCodeCollision = errors.New("code collision")

func isUniqueViolation(err error) bool {
	return err != nil && strings.Contains(strings.ToLower(err.Error()), "unique")
}

func (s *Store) CreateJam() (string, error) {
	for attempt := 0; attempt < 8; attempt++ {
		code, err := randomCode(7)
		if err != nil {
			return "", err
		}
		now := nowMs()
		err = s.transaction(func(tx *gorm.DB) error {
			return gorm.G[model.Jam](tx).Create(context.Background(), &model.Jam{
				Code:           code,
				CreatedAt:      now,
				Rev:            1,
				StateUpdatedAt: now,
			})
		})
		if isUniqueViolation(err) {
			continue
		}
		if err != nil {
			return "", err
		}
		return code, nil
	}
	return "", errors.New("could not allocate a jam code")
}

func (s *Store) DeleteJam(code string) error {
	ctx := context.Background()
	return s.transaction(func(tx *gorm.DB) error {
		if _, err := jamByCode(tx, code); err != nil {
			return err
		}
		if _, err := gorm.G[model.Track](tx).Where(gen.Track.JamCode.Eq(code)).Delete(ctx); err != nil {
			return err
		}
		_, err := gorm.G[model.Jam](tx).Where(gen.Jam.Code.Eq(code)).Delete(ctx)
		return err
	})
}

func cleanText(s string, max int) string {
	s = strings.TrimSpace(s)
	if len(s) > max {
		s = s[:max]
	}
	return s
}

func validateSourceURL(raw string) (string, error) {
	u := strings.TrimSpace(raw)
	if u == "" {
		return "", errBadRequest("A source URL is required")
	}
	if len(u) > 2000 {
		return "", errBadRequest("Source URL is too long")
	}
	lower := strings.ToLower(u)
	if !strings.HasPrefix(lower, "http://") && !strings.HasPrefix(lower, "https://") {
		return "", errBadRequest("Source URL must start with http:// or https://")
	}
	return u, nil
}

func (in TrackInput) normalized() (TrackInput, error) {
	out := TrackInput{
		Title:      cleanText(in.Title, 300),
		Artists:    cleanText(in.Artists, 300),
		Album:      cleanText(in.Album, 300),
		Cover:      cleanText(in.Cover, 2000),
		DurationMs: in.DurationMs,
	}
	if out.Title == "" {
		out.Title = "Unknown title"
	}
	if out.DurationMs < 0 {
		out.DurationMs = 0
	}
	u, err := validateSourceURL(in.SourceURL)
	if err != nil {
		return out, err
	}
	out.SourceURL = u
	return out, nil
}

func bumpRev(tx *gorm.DB, code string) error {
	_, err := gorm.G[model.Jam](tx).
		Where(gen.Jam.Code.Eq(code)).
		Set(gen.Jam.Rev.Incr(1)).
		Update(context.Background())
	return err
}

func (s *Store) AddTracks(code string, inputs []TrackInput) (*JamState, error) {
	if len(inputs) == 0 {
		return nil, errBadRequest("No songs to add")
	}
	if len(inputs) > 500 {
		return nil, errBadRequest("Too many songs at once (max 500)")
	}
	clean := make([]TrackInput, 0, len(inputs))
	for _, in := range inputs {
		c, err := in.normalized()
		if err != nil {
			return nil, err
		}
		clean = append(clean, c)
	}
	ctx := context.Background()
	return s.withTxState(code, func(tx *gorm.DB) error {
		if _, err := jamByCode(tx, code); err != nil {
			return err
		}
		last, err := gen.TrackQueries[model.Track](tx).LastPosition(ctx, code)
		if err != nil {
			return err
		}
		now := nowMs()
		rows := make([]model.Track, 0, len(clean))
		for i, t := range clean {
			rows = append(rows, model.Track{
				JamCode:    code,
				Position:   last + 1 + i,
				Title:      t.Title,
				Artists:    t.Artists,
				Album:      t.Album,
				Cover:      t.Cover,
				SourceURL:  t.SourceURL,
				DurationMs: t.DurationMs,
				AddedAt:    now,
			})
		}
		if err := gorm.G[model.Track](tx).CreateInBatches(ctx, &rows, 100); err != nil {
			return err
		}
		return bumpRev(tx, code)
	})
}

func (s *Store) UpdateTrack(code string, id int64, p TrackPatch) (*JamState, error) {
	ctx := context.Background()
	return s.withTxState(code, func(tx *gorm.DB) error {
		t, err := trackByID(tx, code, id)
		if err != nil {
			return err
		}
		if p.Title != nil {
			v := cleanText(*p.Title, 300)
			if v == "" {
				return errBadRequest("Title cannot be empty")
			}
			t.Title = v
		}
		if p.Artists != nil {
			t.Artists = cleanText(*p.Artists, 300)
		}
		if p.Album != nil {
			t.Album = cleanText(*p.Album, 300)
		}
		if p.Cover != nil {
			t.Cover = cleanText(*p.Cover, 2000)
		}
		if p.SourceURL != nil {
			u, err := validateSourceURL(*p.SourceURL)
			if err != nil {
				return err
			}
			t.SourceURL = u
		}
		if p.DurationMs != nil {
			d := *p.DurationMs
			if d < 0 {
				d = 0
			}
			t.DurationMs = d
		}
		if _, err := gorm.G[model.Track](tx).
			Where(gen.Track.JamCode.Eq(code), gen.Track.ID.Eq(id)).
			Set(
				gen.Track.Title.Set(t.Title),
				gen.Track.Artists.Set(t.Artists),
				gen.Track.Album.Set(t.Album),
				gen.Track.Cover.Set(t.Cover),
				gen.Track.SourceURL.Set(t.SourceURL),
				gen.Track.DurationMs.Set(t.DurationMs),
			).
			Update(ctx); err != nil {
			return err
		}
		return bumpRev(tx, code)
	})
}

// DeleteTrack removes a song, compacts positions, and moves playback on if the
// removed song was playing.
func (s *Store) DeleteTrack(code string, id int64) (*JamState, error) {
	ctx := context.Background()
	return s.withTxState(code, func(tx *gorm.DB) error {
		jam, err := jamByCode(tx, code)
		if err != nil {
			return err
		}
		t, err := trackByID(tx, code, id)
		if err != nil {
			return err
		}
		if _, err := gorm.G[model.Track](tx).Where(gen.Track.JamCode.Eq(code), gen.Track.ID.Eq(id)).Delete(ctx); err != nil {
			return err
		}

		now := nowMs()
		jams := gen.JamQueries[model.Jam](tx)
		if jam.CurrentTrackID != nil && *jam.CurrentTrackID == id {
			next, err := upcomingQuery(tx, code).Where(gen.Track.Position.Gt(t.Position)).First(ctx)
			switch {
			case err == nil:
				if err := jams.StartPlayback(ctx, code, next.ID, now); err != nil {
					return err
				}
			case errors.Is(err, gorm.ErrRecordNotFound):
				if err := jams.StopPlayback(ctx, code, now); err != nil {
					return err
				}
			default:
				return err
			}
		} else if err := bumpRev(tx, code); err != nil {
			return err
		}

		// Compact positions so they stay contiguous 0..n-1.
		remaining, err := gorm.G[model.Track](tx).
			Where(gen.Track.JamCode.Eq(code)).
			Order(gen.Track.Position.Asc()).
			Order(gen.Track.ID.Asc()).
			Find(ctx)
		if err != nil {
			return err
		}
		for i := range remaining {
			if remaining[i].Position == i {
				continue
			}
			if _, err := gorm.G[model.Track](tx).
				Where(gen.Track.ID.Eq(remaining[i].ID)).
				Set(gen.Track.Position.Set(i)).
				Update(ctx); err != nil {
				return err
			}
		}
		return nil
	})
}

// Reorder changes the order of upcoming (not yet played) songs. Played songs
// keep the front of the queue so the played/up-next split stays a clean prefix.
func (s *Store) Reorder(code string, ids []int64) (*JamState, error) {
	ctx := context.Background()
	return s.withTxState(code, func(tx *gorm.DB) error {
		jam, err := jamByCode(tx, code)
		if err != nil {
			return err
		}
		tracks, err := gorm.G[model.Track](tx).
			Where(gen.Track.JamCode.Eq(code)).
			Order(gen.Track.Position.Asc()).
			Order(gen.Track.ID.Asc()).
			Find(ctx)
		if err != nil {
			return err
		}
		unplayed := map[int64]bool{}
		for _, t := range tracks {
			if !t.Played {
				unplayed[t.ID] = true
			}
		}
		if len(ids) != len(unplayed) {
			return errConflict("The queue changed — try again")
		}
		seen := map[int64]bool{}
		for _, id := range ids {
			if !unplayed[id] || seen[id] {
				return errConflict("The queue changed — try again")
			}
			seen[id] = true
		}

		// The playing song always stays first in the upcoming section; it can
		// never be dragged behind other songs (that would break the play order).
		ordered := make([]int64, 0, len(ids))
		if jam.CurrentTrackID != nil && unplayed[*jam.CurrentTrackID] {
			cur := *jam.CurrentTrackID
			if !seen[cur] {
				return errConflict("The queue changed — try again")
			}
			ordered = append(ordered, cur)
			for _, id := range ids {
				if id != cur {
					ordered = append(ordered, id)
				}
			}
		} else {
			ordered = append(ordered, ids...)
		}

		// Played songs are already at positions 0..p-1; upcoming get p..n-1.
		positionOf := make(map[int64]int, len(tracks))
		for _, t := range tracks {
			positionOf[t.ID] = t.Position
		}
		p := len(tracks) - len(unplayed)
		for i, id := range ordered {
			if positionOf[id] == p+i {
				continue
			}
			if _, err := gorm.G[model.Track](tx).
				Where(gen.Track.ID.Eq(id)).
				Set(gen.Track.Position.Set(p + i)).
				Update(ctx); err != nil {
				return err
			}
		}
		return bumpRev(tx, code)
	})
}

func elapsedPos(jam model.Jam, now int64) int64 {
	pos := jam.PositionMs
	if jam.IsPlaying && jam.StateUpdatedAt > 0 {
		if d := now - jam.StateUpdatedAt; d > 0 {
			pos += d
		}
	}
	if pos < 0 {
		pos = 0
	}
	return pos
}

const resumeRestartThresholdMs = 3000

// PlayTrack starts a specific song from the beginning. Everything before it in
// the queue becomes "played"; it and everything after it become upcoming.
func (s *Store) PlayTrack(code string, trackID int64) (*JamState, error) {
	ctx := context.Background()
	return s.withTxState(code, func(tx *gorm.DB) error {
		if _, err := jamByCode(tx, code); err != nil {
			return err
		}
		t, err := trackByID(tx, code, trackID)
		if err != nil {
			return err
		}
		if _, err := gorm.G[model.Track](tx).
			Where(gen.Track.JamCode.Eq(code), gen.Track.Position.Lt(t.Position)).
			Set(gen.Track.Played.Set(true)).
			Update(ctx); err != nil {
			return err
		}
		if _, err := gorm.G[model.Track](tx).
			Where(gen.Track.JamCode.Eq(code), gen.Track.Position.Gte(t.Position)).
			Set(gen.Track.Played.Set(false)).
			Update(ctx); err != nil {
			return err
		}
		return gen.JamQueries[model.Jam](tx).StartPlayback(ctx, code, trackID, nowMs())
	})
}

// Pause freezes playback at the current position, which becomes shared state.
func (s *Store) Pause(code string) (*JamState, error) {
	ctx := context.Background()
	return s.withTxState(code, func(tx *gorm.DB) error {
		jam, err := jamByCode(tx, code)
		if err != nil {
			return err
		}
		if !jam.IsPlaying || jam.CurrentTrackID == nil {
			return nil
		}
		now := nowMs()
		_, err = gorm.G[model.Jam](tx).
			Where(gen.Jam.Code.Eq(code)).
			Set(
				gen.Jam.IsPlaying.Set(false),
				gen.Jam.PositionMs.Set(elapsedPos(jam, now)),
				gen.Jam.StateUpdatedAt.Set(now),
				gen.Jam.Rev.Incr(1),
			).
			Update(ctx)
		return err
	})
}

// Resume continues the current song (restarting it if it had finished), or
// starts the first upcoming song if nothing was selected.
func (s *Store) Resume(code string) (*JamState, error) {
	ctx := context.Background()
	return s.withTxState(code, func(tx *gorm.DB) error {
		jam, err := jamByCode(tx, code)
		if err != nil {
			return err
		}
		now := nowMs()
		jams := gen.JamQueries[model.Jam](tx)
		if jam.CurrentTrackID == nil {
			next, err := upcomingQuery(tx, code).First(ctx)
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return nil
			}
			if err != nil {
				return err
			}
			return jams.StartPlayback(ctx, code, next.ID, now)
		}

		// If the current track was somehow deleted, heal the state.
		cur, err := gorm.G[model.Track](tx).
			Where(gen.Track.JamCode.Eq(code), gen.Track.ID.Eq(*jam.CurrentTrackID)).
			First(ctx)
		if errors.Is(err, gorm.ErrRecordNotFound) {
			next, ferr := upcomingQuery(tx, code).First(ctx)
			if errors.Is(ferr, gorm.ErrRecordNotFound) {
				return jams.StopPlayback(ctx, code, now)
			}
			if ferr != nil {
				return ferr
			}
			return jams.StartPlayback(ctx, code, next.ID, now)
		}
		if err != nil {
			return err
		}
		if jam.IsPlaying {
			return nil
		}
		pos := jam.PositionMs
		if cur.DurationMs > 0 && pos >= cur.DurationMs-500 {
			pos = 0
		}
		_, err = gorm.G[model.Jam](tx).
			Where(gen.Jam.Code.Eq(code)).
			Set(
				gen.Jam.IsPlaying.Set(true),
				gen.Jam.PositionMs.Set(pos),
				gen.Jam.StateUpdatedAt.Set(now),
				gen.Jam.Rev.Incr(1),
			).
			Update(ctx)
		return err
	})
}

// Next marks the current song as played and starts the next upcoming one. If
// expectedTrackID is set, the call is ignored unless that song is still the
// current one (guards against duplicate "ended" reports from several clients).
func (s *Store) Next(code string, expectedTrackID *int64) (*JamState, error) {
	ctx := context.Background()
	return s.withTxState(code, func(tx *gorm.DB) error {
		jam, err := jamByCode(tx, code)
		if err != nil {
			return err
		}
		if jam.CurrentTrackID == nil {
			return nil
		}
		if expectedTrackID != nil && *expectedTrackID != *jam.CurrentTrackID {
			return nil
		}
		cur, err := trackByID(tx, code, *jam.CurrentTrackID)
		if err != nil {
			return err
		}
		now := nowMs()
		if _, err := gorm.G[model.Track](tx).
			Where(gen.Track.JamCode.Eq(code), gen.Track.ID.Eq(cur.ID)).
			Set(gen.Track.Played.Set(true)).
			Update(ctx); err != nil {
			return err
		}
		next, err := upcomingQuery(tx, code).Where(gen.Track.Position.Gt(cur.Position)).First(ctx)
		jams := gen.JamQueries[model.Jam](tx)
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return jams.StopPlayback(ctx, code, now)
		}
		if err != nil {
			return err
		}
		return jams.StartPlayback(ctx, code, next.ID, now)
	})
}

// Prev restarts the current song if it has been playing for more than a few
// seconds, otherwise jumps back to the previous song (re-opening the queue from
// that song onwards).
func (s *Store) Prev(code string) (*JamState, error) {
	ctx := context.Background()
	return s.withTxState(code, func(tx *gorm.DB) error {
		jam, err := jamByCode(tx, code)
		if err != nil {
			return err
		}
		if jam.CurrentTrackID == nil {
			return nil
		}
		cur, err := trackByID(tx, code, *jam.CurrentTrackID)
		if err != nil {
			return err
		}
		now := nowMs()
		restart := func() error {
			_, err := gorm.G[model.Jam](tx).
				Where(gen.Jam.Code.Eq(code)).
				Set(
					gen.Jam.PositionMs.Set(0),
					gen.Jam.StateUpdatedAt.Set(now),
					gen.Jam.Rev.Incr(1),
				).
				Update(ctx)
			return err
		}
		if elapsedPos(jam, now) > resumeRestartThresholdMs {
			return restart()
		}
		prev, err := gorm.G[model.Track](tx).
			Where(gen.Track.JamCode.Eq(code), gen.Track.Position.Lt(cur.Position)).
			Order(gen.Track.Position.Desc()).
			Order(gen.Track.ID.Desc()).
			First(ctx)
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return restart()
		}
		if err != nil {
			return err
		}
		if _, err := gorm.G[model.Track](tx).
			Where(gen.Track.JamCode.Eq(code), gen.Track.Position.Gte(prev.Position)).
			Set(gen.Track.Played.Set(false)).
			Update(ctx); err != nil {
			return err
		}
		return gen.JamQueries[model.Jam](tx).StartPlayback(ctx, code, prev.ID, now)
	})
}

func (s *Store) Seek(code string, positionMs int64) (*JamState, error) {
	ctx := context.Background()
	return s.withTxState(code, func(tx *gorm.DB) error {
		jam, err := jamByCode(tx, code)
		if err != nil {
			return err
		}
		if jam.CurrentTrackID == nil {
			return nil
		}
		if positionMs < 0 {
			positionMs = 0
		}
		cur, err := trackByID(tx, code, *jam.CurrentTrackID)
		if err != nil {
			return err
		}
		if cur.DurationMs > 0 && positionMs > cur.DurationMs {
			positionMs = cur.DurationMs
		}
		now := nowMs()
		_, err = gorm.G[model.Jam](tx).
			Where(gen.Jam.Code.Eq(code)).
			Set(
				gen.Jam.PositionMs.Set(positionMs),
				gen.Jam.StateUpdatedAt.Set(now),
				gen.Jam.Rev.Incr(1),
			).
			Update(ctx)
		return err
	})
}
