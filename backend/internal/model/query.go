package model

// JamQueries is the SQL-template surface for jams. gorm.io/cli/gorm reads the
// comments below and generates typed methods on JamQueries[model.Jam](db);
// @@table becomes the model's table name and @name binds the Go parameter.
type JamQueries[T any] interface {
	// UPDATE @@table SET current_track_id = @trackID, is_playing = 1, position_ms = 0, state_updated_at = @now, rev = rev + 1 WHERE code = @code
	StartPlayback(code string, trackID int64, now int64) error

	// UPDATE @@table SET current_track_id = NULL, is_playing = 0, position_ms = 0, state_updated_at = @now, rev = rev + 1 WHERE code = @code
	StopPlayback(code string, now int64) error
}

// TrackQueries is the SQL-template surface for tracks (aggregates that are
// simpler to write as SQL than to build with the field helpers).
type TrackQueries[T any] interface {
	// SELECT COALESCE(MAX(position), -1) FROM @@table WHERE jam_code = @code
	LastPosition(code string) (int, error)
}
