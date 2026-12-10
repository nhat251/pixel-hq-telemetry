CREATE TABLE IF NOT EXISTS installs (
  install_id TEXT PRIMARY KEY,
  first_seen_day TEXT NOT NULL,
  last_seen_day TEXT NOT NULL,
  first_play_day TEXT,
  last_play_day TEXT,
  os TEXT NOT NULL,
  version TEXT NOT NULL,
  open_days INTEGER NOT NULL DEFAULT 0,
  play_days INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS daily_events (
  day TEXT NOT NULL,
  install_id TEXT NOT NULL,
  event TEXT NOT NULL,
  os TEXT NOT NULL,
  version TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (day, install_id, event)
);

CREATE INDEX IF NOT EXISTS idx_daily_events_day_event ON daily_events (day, event);
CREATE INDEX IF NOT EXISTS idx_daily_events_install ON daily_events (install_id);
CREATE INDEX IF NOT EXISTS idx_installs_os ON installs (os);
CREATE INDEX IF NOT EXISTS idx_installs_version ON installs (version);
