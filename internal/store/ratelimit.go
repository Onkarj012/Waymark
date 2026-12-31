package store

import (
	"fmt"
	"time"
)

// Fixed width, unlike RFC3339Nano, so text comparison orders times correctly.
// It is also the format the Workers port writes.
const rateLimitTime = "2006-01-02T15:04:05.000Z"

// AllowRequest counts a request against a fixed window and reports whether it
// is within the limit. workers/src/ratelimit.ts runs the same statement, which
// changes a row only when the request is allowed.
func (s *Store) AllowRequest(key string, limit int, window time.Duration, now time.Time) (bool, error) {
	res, err := s.db.Exec(`INSERT INTO rate_limits (key, window_start, count) VALUES (?1, ?2, 1)
		ON CONFLICT(key) DO UPDATE SET
		  count = CASE WHEN window_start <= ?3 THEN 1 ELSE count + 1 END,
		  window_start = CASE WHEN window_start <= ?3 THEN excluded.window_start ELSE window_start END
		WHERE window_start <= ?3 OR count < ?4`,
		key, now.UTC().Format(rateLimitTime), now.Add(-window).UTC().Format(rateLimitTime), limit)
	if err != nil {
		return false, fmt.Errorf("count request: %w", err)
	}
	n, err := res.RowsAffected()
	return n > 0, err
}

// PruneRateLimits deletes the counters whose window started by cutoff.
func (s *Store) PruneRateLimits(cutoff time.Time) (int, error) {
	res, err := s.db.Exec(`DELETE FROM rate_limits WHERE window_start <= ?`, cutoff.UTC().Format(rateLimitTime))
	if err != nil {
		return 0, fmt.Errorf("prune rate limits: %w", err)
	}
	n, _ := res.RowsAffected()
	return int(n), nil
}
