-- 00003 intelligence, AI and engagement: fraud alerts, reports, RAG documents, AI conversations
-- and messages, notifications and notification preferences.
-- Rollback: forward-only. On a fresh install drop these tables; otherwise restore from backup.

CREATE TABLE fraud_alerts (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  type VARCHAR(64) NOT NULL,
  severity VARCHAR(32) NOT NULL,
  title VARCHAR(255) NOT NULL,
  reason TEXT NOT NULL,
  details JSONB NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'open',
  deleted_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_fraud_alerts_org_type ON fraud_alerts (organization_id, type);

CREATE TABLE reports (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  type VARCHAR(64) NOT NULL,
  report VARCHAR(255) NOT NULL,
  owner VARCHAR(255) NULL,
  period VARCHAR(64) NULL,
  status VARCHAR(32) NOT NULL,
  updated VARCHAR(64) NULL,
  content TEXT NULL,
  created_by TEXT NULL,
  deleted_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_reports_org_created ON reports (organization_id, created_at DESC) WHERE deleted_at IS NULL;

CREATE TABLE documents (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  title VARCHAR(255) NOT NULL,
  content TEXT NOT NULL,
  source_url TEXT NULL,
  chunks JSONB NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(chunks) = 'array'),
  deleted_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_documents_org ON documents (organization_id) WHERE deleted_at IS NULL;

CREATE TABLE ai_conversations (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  -- A human user id or an API-key principal ("apikey:<id>"), so no FK to users.
  user_id TEXT NOT NULL,
  title VARCHAR(255) NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  deleted_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_ai_conversations_org ON ai_conversations (organization_id, created_at DESC) WHERE deleted_at IS NULL;

-- Messages inherit their tenant from the conversation; routes verify conversation ownership first.
CREATE TABLE ai_messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES ai_conversations(id) ON DELETE CASCADE,
  role VARCHAR(16) NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
  content TEXT NOT NULL,
  agent_used VARCHAR(64) NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_ai_messages_conversation ON ai_messages (conversation_id, created_at);

CREATE TABLE notifications (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL,
  type VARCHAR(64) NOT NULL,
  message TEXT NOT NULL,
  priority VARCHAR(32) NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'Unread',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, user_id) REFERENCES users (organization_id, id) ON DELETE RESTRICT
);
CREATE INDEX idx_notifications_org_user ON notifications (organization_id, user_id, created_at DESC);

CREATE TABLE notification_preferences (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL,
  email BOOLEAN NOT NULL DEFAULT true,
  in_app BOOLEAN NOT NULL DEFAULT true,
  slack BOOLEAN NOT NULL DEFAULT false,
  teams BOOLEAN NOT NULL DEFAULT false,
  priority_minimum VARCHAR(32) NOT NULL DEFAULT 'Low',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, user_id)
);
