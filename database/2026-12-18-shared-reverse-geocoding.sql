CREATE TABLE IF NOT EXISTS reverse_geocode_gate (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  lease_id uuid,
  available_at timestamptz NOT NULL DEFAULT '-infinity'
);

INSERT INTO reverse_geocode_gate (singleton) VALUES (true) ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS reverse_geocode_cache (
  cache_key text PRIMARY KEY,
  result jsonb NOT NULL,
  expires_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS reverse_geocode_cache_expiry_idx ON reverse_geocode_cache (expires_at);
