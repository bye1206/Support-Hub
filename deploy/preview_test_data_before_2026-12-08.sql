\set ON_ERROR_STOP on
\pset pager off
BEGIN READ ONLY;

\echo 'Database being inspected:'
SELECT current_database() AS database_name;

\echo 'Tickets created before 2026-12-08 16:00 Moscow time:'
SELECT t.id, t.created_at AT TIME ZONE 'Europe/Moscow' AS created_msk,
       t.status, t.assignee_id, u.display_name AS user_name
FROM tickets AS t
JOIN users AS u ON u.id = t.user_id
WHERE t.created_at < TIMESTAMPTZ '2026-12-08 16:00:00+03'
ORDER BY t.created_at, t.id;

\echo 'Copy ticket_count and active_ticket_count into the purge command only after reviewing the list:'
WITH selected AS (
    SELECT id, conversation_id
    FROM tickets
    WHERE created_at < TIMESTAMPTZ '2026-12-08 16:00:00+03'
)
SELECT count(*) AS ticket_count,
       count(*) FILTER (WHERE t.status NOT IN ('RESOLVED', 'CLOSED')) AS active_ticket_count,
       (SELECT count(*) FROM messages AS m WHERE m.conversation_id IN
           (SELECT conversation_id FROM selected)) AS messages,
       (SELECT count(*) FROM message_attachments AS a WHERE a.conversation_id IN
           (SELECT conversation_id FROM selected)) AS attachments,
       (SELECT count(*) FROM ticket_ratings AS r WHERE r.ticket_id IN
           (SELECT id FROM selected)) AS support_scores_and_reviews,
        (SELECT count(*) FROM user_interaction_ratings AS r WHERE r.ticket_id IN
            (SELECT id FROM selected)) AS operator_user_scores_and_reviews

FROM selected AS s
JOIN tickets AS t ON t.id = s.id;

COMMIT;
