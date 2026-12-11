-- Read-only check for the 08:47 queue surge. Times are Moscow (UTC+3).
-- Run on the VM:
-- sudo -u postgres psql support_hub -f check_morning_queue.sql

\pset pager off

\echo '=== created around 08:30-09:10 ==='
SELECT status, count(*)
FROM tickets
WHERE created_at >= timestamptz '2026-12-09 08:30+03'
  AND created_at <  timestamptz '2026-12-09 09:10+03'
GROUP BY status
ORDER BY count(*) DESC;

\echo '=== left AI_PROCESSING around 08:30-09:10 ==='
SELECT date_trunc('minute', changed_at) AS minute, count(*)
FROM ticket_status_history
WHERE kind = 'status'
  AND from_status = 'AI_PROCESSING'
  AND changed_at >= timestamptz '2026-12-09 08:30+03'
  AND changed_at <  timestamptz '2026-12-09 09:10+03'
GROUP BY 1
ORDER BY 1;

\echo '=== where they went ==='
SELECT to_status, count(*)
FROM ticket_status_history
WHERE kind = 'status'
  AND from_status = 'AI_PROCESSING'
  AND changed_at >= timestamptz '2026-12-09 08:30+03'
  AND changed_at <  timestamptz '2026-12-09 09:10+03'
GROUP BY to_status
ORDER BY count(*) DESC;

\echo '=== auto assignments around the surge ==='
SELECT date_trunc('minute', created_at) AS minute, count(*)
FROM audit_logs
WHERE action = 'ticket.assigned'
  AND created_at >= timestamptz '2026-12-09 08:30+03'
  AND created_at <  timestamptz '2026-12-09 09:10+03'
GROUP BY 1
ORDER BY 1;
