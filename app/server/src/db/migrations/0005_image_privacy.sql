-- Images are private until a vision check (or the owner) says they may be public.
-- unchecked: older media. pending: new image waiting for the check. private: audio, files, risky images,
-- or the owner's choice. held: the check was unsure or failed; private until the owner decides.
-- public: judged safe, or the owner chose it. Only public images may appear in anything that leaves the owner's login.
ALTER TABLE media ADD COLUMN privacy_state TEXT NOT NULL DEFAULT 'unchecked';

-- What the check saw. The reason can quote names or messages, so it is owner-only like private_originals.
CREATE TABLE image_checks (
  owner_id TEXT NOT NULL, media_id TEXT NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('safe','private','unsure','check_failed')),
  categories_json TEXT NOT NULL, reason TEXT NOT NULL, model TEXT NOT NULL,
  checked_at TEXT NOT NULL, decided_by TEXT,
  PRIMARY KEY (owner_id, media_id)
) STRICT;
