CREATE TABLE IF NOT EXISTS starter_dodo_portal_authorizations (
  order_id TEXT PRIMARY KEY REFERENCES starter_orders(id)
);
