-- Privacy: new text is checked before anything reads it. Whatever is read downstream
-- (processing, agents, chat, search, MCP, the public export, events) is the cleaned copy.
-- The original lives only here, readable by the signed-in owner and never exported.
CREATE TABLE private_originals (
  owner_id TEXT NOT NULL, object_kind TEXT NOT NULL, object_id TEXT NOT NULL, field TEXT NOT NULL,
  text TEXT NOT NULL, findings_json TEXT, created_at TEXT NOT NULL, created_by TEXT NOT NULL,
  PRIMARY KEY (owner_id, object_kind, object_id, field)
) STRICT;

-- A part held for the owner: the proposed replacement (when there is one) and why it waits.
CREATE TABLE privacy_holds (
  owner_id TEXT NOT NULL, object_kind TEXT NOT NULL, object_id TEXT NOT NULL, field TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('unsure','check_failed')),
  proposed_text TEXT, findings_json TEXT NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY (owner_id, object_kind, object_id, field)
) STRICT;

-- unchecked: older data, handled by the redaction cleanup. pending: raw text is only in private_originals.
-- clean: checked, nothing to change. cleaned: rewritten, original kept. held: waiting for the owner.
-- approved: the owner kept the original text.
ALTER TABLE dumps ADD COLUMN privacy_state TEXT NOT NULL DEFAULT 'unchecked';
ALTER TABLE transcripts ADD COLUMN privacy_state TEXT NOT NULL DEFAULT 'unchecked';
