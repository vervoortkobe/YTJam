// Package model holds the persistent entities (GORM models) and the query
// interface that gorm.io/cli/gorm turns into typed helpers under internal/gen.
//
// Regenerate after changing these files:
//
//	go tool gorm gen -i ./internal/model -o ./internal/gen
package model

// Jam is one shared listening room. The playback columns hold the room's
// shared transport state; every change to them bumps Rev so polling clients
// can tell at a glance that something moved.
//
// The defaults mirror the schema created by earlier releases of YTJam, so
// AutoMigrate upgrades an existing database file in place instead of failing
// or losing rows.
type Jam struct {
	Code           string `gorm:"column:code;primaryKey;not null"`
	CreatedAt      int64  `gorm:"column:created_at;not null;autoCreateTime:false"`
	Rev            int64  `gorm:"column:rev;not null;default:1"`
	CurrentTrackID *int64 `gorm:"column:current_track_id"`
	IsPlaying      bool   `gorm:"column:is_playing;not null;default:0"`
	PositionMs     int64  `gorm:"column:position_ms;not null;default:0"`
	StateUpdatedAt int64  `gorm:"column:state_updated_at;not null;default:0"`
}

func (Jam) TableName() string { return "jams" }

// Track is one song in a jam's queue. Played tracks always form a prefix of
// the queue, so Position 0..played-1 are history and the rest is "up next".
type Track struct {
	ID         int64  `gorm:"column:id;primaryKey;autoIncrement"`
	JamCode    string `gorm:"column:jam_code;not null;index:idx_tracks_jam,priority:1"`
	Position   int    `gorm:"column:position;not null;index:idx_tracks_jam,priority:2"`
	Title      string `gorm:"column:title;not null"`
	Artists    string `gorm:"column:artists;not null;default:''"`
	Album      string `gorm:"column:album;not null;default:''"`
	Cover      string `gorm:"column:cover;not null;default:''"`
	SourceURL  string `gorm:"column:source_url;not null"`
	DurationMs int64  `gorm:"column:duration_ms;not null;default:0"`
	Played     bool   `gorm:"column:played;not null;default:0"`
	AddedAt    int64  `gorm:"column:added_at;not null"`
}

func (Track) TableName() string { return "tracks" }
