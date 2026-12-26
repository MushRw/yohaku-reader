-- Store `.ysrc` bytes in D1 beside their metadata instead of R2.
-- R2 is not enabled on a fresh Cloudflare account by default and needs a
-- payment method, which blocked deployment; each package is capped at 2 MB and
-- each account at 50, so a BLOB column fits D1's free tier and the deployment
-- only needs one binding. The R2 layout never accepted a real upload, so there
-- is no object to copy across.
DROP TABLE IF EXISTS sources;

CREATE TABLE sources (
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  version TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  bytes BLOB NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, id)
);

CREATE INDEX idx_sources_user ON sources(user_id);
