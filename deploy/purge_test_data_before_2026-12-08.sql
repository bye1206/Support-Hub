\set ON_ERROR_STOP on
\pset pager off
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

CREATE TEMP TABLE _sh_purge_tickets ON COMMIT DROP AS
SELECT id, conversation_id
FROM tickets
WHERE created_at < TIMESTAMPTZ '2026-12-08 16:00:00+03';

CREATE TEMP TABLE _sh_purge_messages ON COMMIT DROP AS
SELECT id FROM messages WHERE conversation_id IN
    (SELECT conversation_id FROM _sh_purge_tickets);

CREATE TEMP TABLE _sh_purge_runs ON COMMIT DROP AS
SELECT id FROM ai_processing_runs WHERE conversation_id IN
    (SELECT conversation_id FROM _sh_purge_tickets);

CREATE TEMP TABLE _sh_purge_files ON COMMIT DROP AS
SELECT DISTINCT storage_key FROM message_attachments WHERE conversation_id IN
    (SELECT conversation_id FROM _sh_purge_tickets);

SELECT set_config('sh_purge.expected_database', :'expected_database', true);
SELECT set_config('sh_purge.expected_count', :'expected_count', true);
SELECT set_config('sh_purge.expected_active_count', :'expected_active_count', true);

DO $guard$
DECLARE
    actual_count bigint;
    active_count bigint;
BEGIN
    IF current_database() <> current_setting('sh_purge.expected_database') THEN
        RAISE EXCEPTION 'Refusing to purge unexpected database: %', current_database();
    END IF;
    SELECT count(*), count(*) FILTER (WHERE t.status NOT IN ('RESOLVED', 'CLOSED'))
    INTO actual_count, active_count
    FROM _sh_purge_tickets AS p
    JOIN tickets AS t ON t.id = p.id;
    IF actual_count <> current_setting('sh_purge.expected_count')::bigint OR
       active_count <> current_setting('sh_purge.expected_active_count')::bigint THEN
        RAISE EXCEPTION 'Ticket counts changed: found %, active %, expected %, active %',
            actual_count, active_count,
            current_setting('sh_purge.expected_count'),
            current_setting('sh_purge.expected_active_count');
    END IF;
    IF EXISTS (
        SELECT 1 FROM tickets AS t
        WHERE t.conversation_id IN (SELECT conversation_id FROM _sh_purge_tickets)
          AND t.id NOT IN (SELECT id FROM _sh_purge_tickets)
    ) THEN
        RAISE EXCEPTION 'Selected conversation is shared with a retained ticket';
    END IF;
END
$guard$;

CREATE TEMP TABLE _sh_purge_outbox (id uuid PRIMARY KEY) ON COMMIT DROP;
INSERT INTO _sh_purge_outbox (id)
SELECT o.id FROM outbox_events AS o
WHERE
    (o.aggregate_type = 'ticket' AND o.aggregate_id IN
        (SELECT id FROM _sh_purge_tickets))
    OR (o.aggregate_type = 'conversation' AND o.aggregate_id IN
        (SELECT conversation_id FROM _sh_purge_tickets))
    OR (o.aggregate_type = 'message' AND o.aggregate_id IN
        (SELECT id FROM _sh_purge_messages))
    OR (o.aggregate_type = 'ai_run' AND o.aggregate_id IN
        (SELECT id FROM _sh_purge_runs))
    OR EXISTS (
        SELECT 1 FROM _sh_purge_tickets AS t
        WHERE o.payload->>'ticket_id' = t.id::text
           OR o.payload->>'conversation_id' = t.conversation_id::text
    )
    OR EXISTS (
        SELECT 1 FROM _sh_purge_messages AS m
        WHERE o.payload->>'message_id' = m.id::text
           OR o.payload->>'offer_message_id' = m.id::text
    );

INSERT INTO _sh_purge_outbox (id)
SELECT o.id FROM outbox_events AS o
WHERE (o.aggregate_type = 'outbox_event' AND o.aggregate_id IN
        (SELECT id FROM _sh_purge_outbox))
   OR o.payload->>'source_event_id' IN
        (SELECT id::text FROM _sh_purge_outbox)
ON CONFLICT (id) DO NOTHING;

\echo 'Scoped rows selected for deletion:'
SELECT (SELECT count(*) FROM _sh_purge_tickets) AS tickets,
       (SELECT count(*) FROM _sh_purge_messages) AS messages,
       (SELECT count(*) FROM _sh_purge_files) AS file_keys,
       (SELECT count(*) FROM _sh_purge_outbox) AS outbox_events;

DELETE FROM notifications WHERE ticket_id IN (SELECT id FROM _sh_purge_tickets);
DELETE FROM helped_offers WHERE ticket_id IN (SELECT id FROM _sh_purge_tickets);
DELETE FROM ticket_tags WHERE ticket_id IN (SELECT id FROM _sh_purge_tickets);

DO $ratings$
BEGIN
    IF EXISTS (
        SELECT 1 FROM user_interaction_ratings
        WHERE ticket_id IN (SELECT id FROM _sh_purge_tickets)
    ) THEN
        EXECUTE 'ALTER TABLE user_interaction_ratings DISABLE TRIGGER user_interaction_ratings_immutable';
        DELETE FROM user_interaction_ratings
        WHERE ticket_id IN (SELECT id FROM _sh_purge_tickets);
        EXECUTE 'ALTER TABLE user_interaction_ratings ENABLE TRIGGER user_interaction_ratings_immutable';
    END IF;
END
$ratings$;

DELETE FROM ticket_ratings WHERE ticket_id IN (SELECT id FROM _sh_purge_tickets);
DELETE FROM ticket_completion_snapshots WHERE ticket_id IN
    (SELECT id FROM _sh_purge_tickets);
DELETE FROM ticket_status_history WHERE ticket_id IN (SELECT id FROM _sh_purge_tickets);
DELETE FROM ai_handoffs WHERE conversation_id IN
    (SELECT conversation_id FROM _sh_purge_tickets);
DELETE FROM ai_processing_runs WHERE id IN (SELECT id FROM _sh_purge_runs);
DELETE FROM internal_notes WHERE conversation_id IN
    (SELECT conversation_id FROM _sh_purge_tickets);
DELETE FROM dialog_participation_periods WHERE conversation_id IN
    (SELECT conversation_id FROM _sh_purge_tickets);
DELETE FROM dialog_participants WHERE conversation_id IN
    (SELECT conversation_id FROM _sh_purge_tickets);
DELETE FROM message_attachments WHERE conversation_id IN
    (SELECT conversation_id FROM _sh_purge_tickets);

INSERT INTO file_deletions (storage_key, reason, created_at, next_attempt_at, attempts)
SELECT f.storage_key, 'test_chat_purge_20261208', now(), now(), 0
FROM _sh_purge_files AS f
WHERE NOT EXISTS (SELECT 1 FROM message_attachments AS a WHERE a.storage_key = f.storage_key)
  AND NOT EXISTS (SELECT 1 FROM kb_attachments AS k WHERE k.storage_key = f.storage_key)
ON CONFLICT (storage_key) DO NOTHING;

UPDATE messages SET reply_to_message_id = NULL
WHERE id IN (SELECT id FROM _sh_purge_messages)
  AND reply_to_message_id IS NOT NULL;
DELETE FROM messages WHERE id IN (SELECT id FROM _sh_purge_messages);
DELETE FROM conversation_sessions WHERE conversation_id IN
    (SELECT conversation_id FROM _sh_purge_tickets);
DELETE FROM outbox_events WHERE id IN (SELECT id FROM _sh_purge_outbox);
DELETE FROM tickets WHERE id IN (SELECT id FROM _sh_purge_tickets);
DELETE FROM conversations WHERE id IN
    (SELECT conversation_id FROM _sh_purge_tickets);

DO $verify$
BEGIN
    IF EXISTS (SELECT 1 FROM tickets WHERE created_at < TIMESTAMPTZ '2026-12-08 16:00:00+03')
       OR EXISTS (SELECT 1 FROM conversations WHERE id IN
            (SELECT conversation_id FROM _sh_purge_tickets))
       OR EXISTS (SELECT 1 FROM notifications WHERE ticket_id IN
            (SELECT id FROM _sh_purge_tickets))
       OR EXISTS (SELECT 1 FROM messages WHERE id IN (SELECT id FROM _sh_purge_messages))
       OR EXISTS (SELECT 1 FROM helped_offers WHERE ticket_id IN
            (SELECT id FROM _sh_purge_tickets)) THEN
        RAISE EXCEPTION 'Purge verification failed; transaction will roll back';
    END IF;
    IF EXISTS (
        SELECT 1 FROM pg_trigger
        WHERE tgrelid = 'user_interaction_ratings'::regclass
          AND tgname = 'user_interaction_ratings_immutable'
          AND tgenabled <> 'O'
    ) THEN
        RAISE EXCEPTION 'Immutable ratings trigger is not enabled';
    END IF;
END
$verify$;

COMMIT;
\echo 'Committed. Only selected old tickets and their dependent rows were deleted.'
