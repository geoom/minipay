CREATE TABLE payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  requirement_id UUID NOT NULL REFERENCES requirements (id),
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  status TEXT NOT NULL DEFAULT 'created' CHECK (status IN ('created', 'processing', 'succeeded', 'failed')),
  idempotency_key TEXT UNIQUE,
  request_hash TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  succeeded_at TIMESTAMPTZ,
  failed_at TIMESTAMPTZ,
  CHECK ((idempotency_key IS NULL) = (request_hash IS NULL)),
  CHECK ((status = 'succeeded') = (succeeded_at IS NOT NULL)),
  CHECK ((status = 'failed') = (failed_at IS NOT NULL))
);

CREATE INDEX payments_created_at_id_idx ON payments (created_at DESC, id DESC);
CREATE INDEX payments_requirement_id_idx ON payments (requirement_id);
