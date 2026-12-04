-- Simline schema.

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE oauth_accounts (
  provider TEXT NOT NULL CHECK (provider IN ('google', 'github')),
  provider_account_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (provider, provider_account_id)
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE magic_links (
  token_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);

CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE members (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, user_id)
);

CREATE TABLE devices (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  model TEXT NOT NULL,
  manufacturer TEXT NOT NULL,
  android_version TEXT NOT NULL,
  app_version TEXT NOT NULL,
  app_version_code INTEGER NOT NULL,
  fcm_token TEXT,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
, platform TEXT NOT NULL DEFAULT 'android' CHECK (platform IN ('android', 'macos')), os_version TEXT, delivery_reports INTEGER NOT NULL DEFAULT 1, channels TEXT NOT NULL DEFAULT 'sms');

CREATE TABLE pairing_codes (
  code TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  claimed_at INTEGER,
  device_id TEXT REFERENCES devices(id) ON DELETE SET NULL
);

CREATE TABLE device_tokens (
  token_hash TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);

CREATE TABLE rate_limits (
  key TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (key, window_start)
);

CREATE TABLE api_keys (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  prefix TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  scopes TEXT NOT NULL,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at INTEGER
);

CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  device_id TEXT,
  sim_slot INTEGER,
  direction TEXT NOT NULL CHECK (direction IN ('outbound', 'inbound')),
  contact TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'dispatched', 'accepted', 'sent', 'delivered', 'failed', 'received')),
  error_code TEXT,
  parts INTEGER,
  attempt INTEGER NOT NULL DEFAULT 1,
  api_key_id TEXT,
  agent_id TEXT,
  user_id TEXT,
  idempotency_key TEXT,
  device_local_id TEXT,
  read_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  sent_at INTEGER,
  delivered_at INTEGER
, channel TEXT NOT NULL DEFAULT 'sms', delivery_reports INTEGER NOT NULL DEFAULT 1);

CREATE TABLE message_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL,
  state TEXT NOT NULL,
  at INTEGER NOT NULL,
  detail TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE conversations (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  contact TEXT NOT NULL,
  last_message_id TEXT NOT NULL,
  last_message_at INTEGER NOT NULL,
  unread_count INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, contact)
);

CREATE TABLE device_sims (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  slot INTEGER NOT NULL,
  subscription_id INTEGER,
  carrier TEXT NOT NULL,
  label TEXT,
  phone_number TEXT,
  is_default_sender INTEGER NOT NULL DEFAULT 0,
  sending_enabled INTEGER NOT NULL DEFAULT 1,
  present INTEGER NOT NULL DEFAULT 1,
  is_system_default INTEGER NOT NULL DEFAULT 0,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);

CREATE TABLE webhook_endpoints (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  description TEXT,
  events TEXT NOT NULL,
  device_ids TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  disabled_reason TEXT,
  secret TEXT NOT NULL,
  previous_secret TEXT,
  previous_secret_expires_at INTEGER,
  failing_since INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE webhook_events (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  message_id TEXT,
  device_id TEXT,
  data TEXT,
  created_at INTEGER NOT NULL,
  dispatched_at INTEGER
);

CREATE TABLE webhook_deliveries (
  id TEXT PRIMARY KEY,
  endpoint_id TEXT NOT NULL REFERENCES webhook_endpoints(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL REFERENCES webhook_events(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL,
  replay_of TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER,
  lease_until INTEGER,
  last_status_code INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER
);

CREATE TABLE webhook_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  endpoint_id TEXT NOT NULL REFERENCES webhook_endpoints(id) ON DELETE CASCADE,
  delivery_id TEXT NOT NULL REFERENCES webhook_deliveries(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  ok INTEGER NOT NULL,
  status_code INTEGER,
  error TEXT,
  latency_ms INTEGER NOT NULL,
  response_snippet TEXT,
  at INTEGER NOT NULL
);

CREATE TABLE agents (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  key_prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  policy TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_used_at INTEGER
, kind TEXT NOT NULL DEFAULT 'mcp');

CREATE TABLE agent_approvals (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  contact TEXT NOT NULL,
  body TEXT NOT NULL,
  original_body TEXT,
  sender TEXT,
  reasons TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'expired', 'failed')),
  message_id TEXT,
  error TEXT,
  decided_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  decided_at INTEGER,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
, channel TEXT NOT NULL DEFAULT 'sms');

CREATE TABLE contact_opt_outs (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  contact TEXT NOT NULL,
  opted_out INTEGER NOT NULL,
  keyword TEXT NOT NULL,
  message_id TEXT,
  changed_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, contact)
);

CREATE TABLE telegram_connections (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL UNIQUE REFERENCES workspaces(id) ON DELETE CASCADE,
  bot_id INTEGER NOT NULL UNIQUE,
  bot_username TEXT NOT NULL,
  bot_name TEXT NOT NULL,
  token_ciphertext TEXT NOT NULL,
  webhook_secret_hash TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  forward_texts INTEGER NOT NULL DEFAULT 1,
  include_text INTEGER NOT NULL DEFAULT 1,
  approvals INTEGER NOT NULL DEFAULT 1,
  alert_device_offline INTEGER NOT NULL DEFAULT 0,
  alert_webhook_disabled INTEGER NOT NULL DEFAULT 0,
  alert_usage INTEGER NOT NULL DEFAULT 0,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE telegram_link_codes (
  code_hash TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL REFERENCES telegram_connections(id) ON DELETE CASCADE,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);

CREATE TABLE telegram_chats (
  id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL REFERENCES telegram_connections(id) ON DELETE CASCADE,
  chat_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('private', 'group', 'supergroup', 'channel')),
  title TEXT NOT NULL,
  username TEXT,
  linked_by TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  inactive_reason TEXT,
  linked_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (connection_id, chat_id)
);

CREATE TABLE telegram_threads (
  connection_id TEXT NOT NULL REFERENCES telegram_connections(id) ON DELETE CASCADE,
  chat_id INTEGER NOT NULL,
  tg_message_id INTEGER NOT NULL,
  workspace_id TEXT NOT NULL,
  contact TEXT NOT NULL,
  device_id TEXT,
  sim_slot INTEGER,
  message_id TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (connection_id, chat_id, tg_message_id)
);

CREATE TABLE telegram_sends (
  message_id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL REFERENCES telegram_connections(id) ON DELETE CASCADE,
  chat_id INTEGER NOT NULL,
  tg_message_id INTEGER NOT NULL,
  shown TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE telegram_approval_posts (
  approval_id TEXT NOT NULL REFERENCES agent_approvals(id) ON DELETE CASCADE,
  connection_id TEXT NOT NULL REFERENCES telegram_connections(id) ON DELETE CASCADE,
  chat_id INTEGER NOT NULL,
  tg_message_id INTEGER NOT NULL,
  shown TEXT NOT NULL,
  decided_by_name TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (approval_id, chat_id)
);

CREATE TABLE telegram_updates (
  connection_id TEXT NOT NULL,
  update_id INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  PRIMARY KEY (connection_id, update_id)
);

CREATE TABLE telegram_presence (
  device_id TEXT PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL,
  online INTEGER NOT NULL,
  changed_at INTEGER NOT NULL,
  alerted INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE telegram_alerts (
  connection_id TEXT NOT NULL REFERENCES telegram_connections(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  sent_at INTEGER NOT NULL,
  PRIMARY KEY (connection_id, key)
);

CREATE TABLE user_preferences (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  email_onboarding INTEGER NOT NULL DEFAULT 1,
  email_phone_alerts INTEGER NOT NULL DEFAULT 1,
  email_usage INTEGER NOT NULL DEFAULT 1,
  email_weekly_summary INTEGER NOT NULL DEFAULT 0,
  onboarding_dismissed_at INTEGER,
  updated_at INTEGER NOT NULL
);

CREATE TABLE notifications (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('welcome', 'phone_unreachable', 'first_delivered', 'usage_warning', 'weekly_summary')),
  category TEXT NOT NULL CHECK (category IN ('onboarding', 'phone_alerts', 'usage', 'weekly_summary')),
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
  ref TEXT,
  subject TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'failed', 'skipped')),
  reason TEXT,
  attempts INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  sent_at INTEGER
);

CREATE TABLE device_inbound_filters (
  device_id TEXT PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  filters TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL
);

CREATE TABLE device_diagnostics (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX oauth_accounts_user ON oauth_accounts(user_id);

CREATE INDEX sessions_user ON sessions(user_id);

CREATE INDEX magic_links_email ON magic_links(email);

CREATE INDEX members_user ON members(user_id);

CREATE INDEX devices_workspace ON devices(workspace_id);

CREATE INDEX device_tokens_device ON device_tokens(device_id);

CREATE INDEX api_keys_workspace ON api_keys(workspace_id);

CREATE INDEX messages_workspace_contact_created ON messages(workspace_id, contact, created_at, id);

CREATE INDEX messages_workspace_created ON messages(workspace_id, created_at, id);

CREATE UNIQUE INDEX messages_idempotency ON messages(workspace_id, idempotency_key);

CREATE UNIQUE INDEX messages_inbound_local ON messages(device_id, device_local_id);

CREATE UNIQUE INDEX message_events_dedupe ON message_events(message_id, attempt, state);

CREATE INDEX conversations_recent ON conversations(workspace_id, last_message_at, contact);

CREATE INDEX device_sims_device ON device_sims(device_id);

CREATE INDEX device_sims_phone_number ON device_sims(phone_number) WHERE phone_number IS NOT NULL;

CREATE UNIQUE INDEX device_sims_one_default ON device_sims(device_id) WHERE is_default_sender = 1;

CREATE INDEX webhook_endpoints_workspace ON webhook_endpoints(workspace_id);

CREATE INDEX webhook_events_pending ON webhook_events(created_at) WHERE dispatched_at IS NULL;

CREATE INDEX webhook_events_created ON webhook_events(created_at);

CREATE UNIQUE INDEX webhook_deliveries_once ON webhook_deliveries(endpoint_id, event_id) WHERE replay_of IS NULL;

CREATE INDEX webhook_deliveries_endpoint ON webhook_deliveries(endpoint_id, created_at);

CREATE INDEX webhook_deliveries_due ON webhook_deliveries(next_attempt_at) WHERE status = 'pending';

CREATE INDEX webhook_deliveries_event ON webhook_deliveries(event_id);

CREATE INDEX webhook_attempts_endpoint ON webhook_attempts(endpoint_id, id);

CREATE INDEX webhook_attempts_delivery ON webhook_attempts(delivery_id);

CREATE INDEX agents_workspace ON agents(workspace_id, created_at);

CREATE INDEX agent_approvals_workspace_status ON agent_approvals(workspace_id, status, created_at);

CREATE INDEX agent_approvals_agent ON agent_approvals(agent_id, created_at);

CREATE INDEX messages_agent_created ON messages(agent_id, created_at);

CREATE INDEX telegram_link_codes_connection ON telegram_link_codes(connection_id);

CREATE INDEX telegram_threads_created ON telegram_threads(created_at);

CREATE INDEX telegram_sends_created ON telegram_sends(created_at);

CREATE INDEX telegram_approval_posts_open ON telegram_approval_posts(created_at) WHERE shown = 'pending';

CREATE INDEX telegram_updates_received ON telegram_updates(received_at);

CREATE INDEX telegram_presence_offline ON telegram_presence(changed_at) WHERE online = 0 AND alerted = 0;

CREATE INDEX notifications_user ON notifications(user_id, created_at);

CREATE INDEX notifications_ref ON notifications(kind, ref, created_at);

CREATE INDEX notifications_created ON notifications(created_at);

CREATE INDEX device_diagnostics_device ON device_diagnostics(device_id, created_at);

CREATE INDEX device_diagnostics_created ON device_diagnostics(created_at);

CREATE TRIGGER webhook_events_from_message_events
AFTER INSERT ON message_events
WHEN NEW.state IN ('sent', 'delivered', 'failed', 'received')
BEGIN
  INSERT INTO webhook_events (id, workspace_id, type, message_id, device_id, created_at)
  SELECT 'evt_' || lower(hex(randomblob(16))), m.workspace_id, 'message.' || NEW.state, m.id, m.device_id, NEW.created_at
  FROM messages m
  WHERE m.id = NEW.message_id
    AND EXISTS (SELECT 1 FROM webhook_endpoints e WHERE e.workspace_id = m.workspace_id AND e.enabled = 1);
END;
