PRAGMA foreign_keys=OFF;
BEGIN TRANSACTION;
CREATE TABLE messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, channel TEXT NOT NULL, text TEXT NOT NULL,
  re TEXT, reply_to TEXT, by TEXT NOT NULL, labels TEXT NOT NULL DEFAULT '{}', reactions TEXT NOT NULL DEFAULT '{}',
  attachments TEXT NOT NULL DEFAULT '[]', blocks TEXT NOT NULL DEFAULT '[]', revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL, idem_key TEXT UNIQUE, deleted INTEGER NOT NULL DEFAULT 0
);
INSERT INTO messages VALUES(1,'msg_0mx8a5vxe17b7e7069f','c','a v1 post',NULL,NULL,'alice','{}','{}','[]','[]',1,'2026-12-04T01:03:47.426Z',NULL,0);
INSERT INTO messages VALUES(2,'msg_0mx8a5vyzb7098bbab1','c','a v1 reply','msg_0mx8a5vxe17b7e7069f',NULL,'bob','{}','{}','[]','[]',1,'2026-12-04T01:03:47.483Z',NULL,0);
INSERT INTO messages VALUES(3,'msg_0mx8a5w0v890aecbaf7','q','a ready v1 task',NULL,NULL,'alice','{"board.task":"ready"}','{}','[]','[]',1,'2026-12-04T01:03:47.551Z',NULL,0);
INSERT INTO messages VALUES(4,'msg_0mx8a5w2qf9df8a6383','q','a claimed v1 task',NULL,NULL,'alice','{"board.task":"claimed"}','{}','[]','[]',1,'2026-12-04T01:03:47.618Z',NULL,0);
CREATE TABLE tasks (
  id TEXT PRIMARY KEY, state TEXT NOT NULL, owner TEXT NOT NULL, for_profile TEXT, needs TEXT NOT NULL DEFAULT '[]',
  epoch INTEGER NOT NULL DEFAULT 0, token TEXT, claim_by TEXT, claim_until INTEGER, lease_ms INTEGER NOT NULL,
  result TEXT, reason TEXT, block_kind TEXT, require_verified INTEGER NOT NULL DEFAULT 0, idem_key TEXT UNIQUE
);
INSERT INTO tasks VALUES('msg_0mx8a5w0v890aecbaf7','ready','alice',NULL,'[]',0,NULL,NULL,NULL,1800000,NULL,NULL,NULL,0,NULL);
INSERT INTO tasks VALUES('msg_0mx8a5w2qf9df8a6383','claimed','alice',NULL,'[]',1,'87316376f50e034cf452484fca00912902e00939035434f96052d369c9bae6f1','bob',4102444800000,1800000,NULL,NULL,NULL,0,NULL);
CREATE TABLE local_claims (
  profile TEXT NOT NULL, task_id TEXT NOT NULL, epoch INTEGER NOT NULL, token TEXT NOT NULL, until INTEGER NOT NULL,
  PRIMARY KEY (profile, task_id)
);
INSERT INTO local_claims VALUES('bob','msg_0mx8a5w2qf9df8a6383',1,'0b02b9fea284efc3abbb06006bc6c3a5',4102444800000);
CREATE TABLE events (
  cursor INTEGER PRIMARY KEY, type TEXT NOT NULL, created_at TEXT NOT NULL, actor TEXT, message_id TEXT,
  channel TEXT, re TEXT, payload TEXT NOT NULL, message TEXT
);
INSERT INTO events VALUES(1,'message.posted','2026-12-04T01:03:47.427Z','alice','msg_0mx8a5vxe17b7e7069f','c','msg_0mx8a5vxe17b7e7069f','{}','{"id":"msg_0mx8a5vxe17b7e7069f","channel":"c","text":"a v1 post","re":null,"replyTo":null,"by":"alice","labels":{},"reactions":{},"attachments":[],"blocks":[],"from":null,"noSync":true,"revision":1,"createdAt":"2026-12-04T01:03:47.426Z"}');
INSERT INTO events VALUES(2,'message.posted','2026-12-04T01:03:47.484Z','bob','msg_0mx8a5vyzb7098bbab1','c','msg_0mx8a5vxe17b7e7069f','{}','{"id":"msg_0mx8a5vyzb7098bbab1","channel":"c","text":"a v1 reply","re":"msg_0mx8a5vxe17b7e7069f","replyTo":null,"by":"bob","labels":{},"reactions":{},"attachments":[],"blocks":[],"from":null,"noSync":true,"revision":1,"createdAt":"2026-12-04T01:03:47.483Z"}');
INSERT INTO events VALUES(3,'message.posted','2026-12-04T01:03:47.552Z','alice','msg_0mx8a5w0v890aecbaf7','q','msg_0mx8a5w0v890aecbaf7','{}','{"id":"msg_0mx8a5w0v890aecbaf7","channel":"q","text":"a ready v1 task","re":null,"replyTo":null,"by":"alice","labels":{"board.task":"ready"},"reactions":{},"attachments":[],"blocks":[],"from":null,"noSync":true,"revision":1,"createdAt":"2026-12-04T01:03:47.551Z"}');
INSERT INTO events VALUES(4,'task.created','2026-12-04T01:03:47.552Z','alice','msg_0mx8a5w0v890aecbaf7','q','msg_0mx8a5w0v890aecbaf7','{"state":"ready","needs":[]}','{"id":"msg_0mx8a5w0v890aecbaf7","channel":"q","text":"a ready v1 task","re":null,"replyTo":null,"by":"alice","labels":{"board.task":"ready"},"reactions":{},"attachments":[],"blocks":[],"from":null,"noSync":true,"revision":1,"createdAt":"2026-12-04T01:03:47.551Z"}');
INSERT INTO events VALUES(5,'task.ready','2026-12-04T01:03:47.552Z','alice','msg_0mx8a5w0v890aecbaf7','q','msg_0mx8a5w0v890aecbaf7','{}','{"id":"msg_0mx8a5w0v890aecbaf7","channel":"q","text":"a ready v1 task","re":null,"replyTo":null,"by":"alice","labels":{"board.task":"ready"},"reactions":{},"attachments":[],"blocks":[],"from":null,"noSync":true,"revision":1,"createdAt":"2026-12-04T01:03:47.551Z"}');
INSERT INTO events VALUES(6,'message.posted','2026-12-04T01:03:47.619Z','alice','msg_0mx8a5w2qf9df8a6383','q','msg_0mx8a5w2qf9df8a6383','{}','{"id":"msg_0mx8a5w2qf9df8a6383","channel":"q","text":"a claimed v1 task","re":null,"replyTo":null,"by":"alice","labels":{"board.task":"ready"},"reactions":{},"attachments":[],"blocks":[],"from":null,"noSync":true,"revision":1,"createdAt":"2026-12-04T01:03:47.618Z"}');
INSERT INTO events VALUES(7,'task.created','2026-12-04T01:03:47.619Z','alice','msg_0mx8a5w2qf9df8a6383','q','msg_0mx8a5w2qf9df8a6383','{"state":"ready","needs":[]}','{"id":"msg_0mx8a5w2qf9df8a6383","channel":"q","text":"a claimed v1 task","re":null,"replyTo":null,"by":"alice","labels":{"board.task":"ready"},"reactions":{},"attachments":[],"blocks":[],"from":null,"noSync":true,"revision":1,"createdAt":"2026-12-04T01:03:47.618Z"}');
INSERT INTO events VALUES(8,'task.ready','2026-12-04T01:03:47.619Z','alice','msg_0mx8a5w2qf9df8a6383','q','msg_0mx8a5w2qf9df8a6383','{}','{"id":"msg_0mx8a5w2qf9df8a6383","channel":"q","text":"a claimed v1 task","re":null,"replyTo":null,"by":"alice","labels":{"board.task":"ready"},"reactions":{},"attachments":[],"blocks":[],"from":null,"noSync":true,"revision":1,"createdAt":"2026-12-04T01:03:47.618Z"}');
INSERT INTO events VALUES(9,'task.claimed','2026-12-04T01:03:47.678Z','bob','msg_0mx8a5w2qf9df8a6383','q','msg_0mx8a5w2qf9df8a6383','{"by":"bob","epoch":1,"until":"2026-12-04T01:33:47.678Z","leaseMs":1800000}','{"id":"msg_0mx8a5w2qf9df8a6383","channel":"q","text":"a claimed v1 task","re":null,"replyTo":null,"by":"alice","labels":{"board.task":"claimed"},"reactions":{},"attachments":[],"blocks":[],"from":null,"noSync":true,"revision":1,"createdAt":"2026-12-04T01:03:47.618Z"}');
CREATE TABLE schemas (
  name TEXT NOT NULL, version INTEGER NOT NULL, definition TEXT NOT NULL, description TEXT, created_at TEXT NOT NULL,
  PRIMARY KEY (name, version)
);
CREATE TABLE watchers (id TEXT PRIMARY KEY, cursor INTEGER NOT NULL, failure_card TEXT);
CREATE TABLE runner (name TEXT PRIMARY KEY, holder TEXT NOT NULL, until INTEGER NOT NULL);
PRAGMA writable_schema=ON;
CREATE TABLE IF NOT EXISTS sqlite_sequence(name,seq);
DELETE FROM sqlite_sequence;
INSERT INTO sqlite_sequence VALUES('messages',4);
CREATE INDEX messages_channel ON messages(channel, seq);
CREATE INDEX messages_re ON messages(re);
CREATE INDEX tasks_state ON tasks(state);
CREATE INDEX events_message ON events(message_id);
PRAGMA writable_schema=OFF;
COMMIT;
PRAGMA user_version=1;
