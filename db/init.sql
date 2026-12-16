-- Runs once, on first start of an empty data volume (docker-entrypoint-initdb.d).
-- A schema change needs `docker compose down -v` to take effect.
CREATE TABLE feedback (
  id text PRIMARY KEY,
  text text NOT NULL,
  received_at timestamptz NOT NULL,
  classified_at timestamptz,
  category text,
  category_confidence double precision,
  complete boolean,
  classification jsonb,
  reason text CHECK (reason IN ('basal_unavailable')),
  route text CHECK (route IN (
    'human-review',
    'orders.where_is_my_order', 'orders.not_delivered', 'orders.incomplete',
    'orders.wrong_item', 'orders.damaged', 'orders.return'
  )),
  priority text CHECK (priority IN ('high', 'normal')),
  threshold double precision,
  routed_at timestamptz
);

CREATE INDEX feedback_queue ON feedback (priority, received_at);
