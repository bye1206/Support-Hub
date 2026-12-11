"""Application settings.

Configuration is centralized and validated at startup (AGENTS.md §6).
Secrets must not get production-usable defaults: values below are local-only
placeholders and must be overridden via environment/.env in any shared environment.
"""

from functools import lru_cache
from typing import Literal

from pydantic import AliasChoices, Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    app_env: Literal["local", "staging", "prod"] = "local"
    app_name: str = "support-hub"
    app_base_url: str = "http://localhost"
    log_level: Literal["DEBUG", "INFO", "WARNING", "ERROR"] = "INFO"

    # Declared in bootstrap so that .env / docker-compose stay stable.
    # Real clients are implemented at stage 2 (implementation plan).
    # Local-only default; must be overridden outside the developer machine.
    database_url: str = (
        "postgresql+asyncpg://support_hub:support_hub@localhost:5432/support_hub"
    )
    redis_url: str = "redis://localhost:6379/0"

    # Object storage (stage 5, attachments; D-016/D-020). Not probed by /readyz
    # and not part of the local dev stack — the corporate network provides storage.
    minio_endpoint: str = "localhost:9000"
    minio_secure: bool = False
    # MinIO product defaults; acceptable for local dev only, override in shared envs.
    minio_access_key: str = "minioadmin"
    minio_secret_key: str = "minioadmin"
    minio_bucket: str = "support-hub-files"

    # Attachments (owner request 2026-11-19): local-disk storage for message
    # files. The directory is created lazily on the first save. MinIO remains
    # the target for a clustered deployment (settings above are reserved).
    files_dir: str = Field(
        default="./data/files", validation_alias=AliasChoices("FILES_DIR")
    )
    max_attachment_mb: int = Field(
        default=25, validation_alias=AliasChoices("MAX_ATTACHMENT_MB")
    )
    max_kb_attachment_mb: int = Field(
        default=50, ge=1, le=1024, validation_alias=AliasChoices("MAX_KB_ATTACHMENT_MB")
    )

    file_cleanup_enabled: bool = False
    file_cleanup_pending_grace_days: int = Field(default=7, ge=7)
    file_cleanup_batch_size: int = Field(default=100, ge=1, le=1000)
    file_cleanup_retry_seconds: int = Field(default=300, ge=1, le=86400)

    # Maximum time one readiness probe may take before the dependency counts as down.
    # Generous default: first connection on a cold machine can be slow (IPv6 fallback).
    readiness_timeout_seconds: float = 5.0

    # Stage 5: service authentication of the existing bot calling our webhook
    # (11.A.1 is an open question; shared-secret header is the PROPOSED measure,
    # token lives outside Support Hub, sent by the bot in Authorization: Bearer).
    # Local-only placeholder; MUST be overridden in any shared environment.
    bot_webhook_token: str = Field(
        default="CHANGE_ME_LOCAL_ONLY_BOT_TOKEN",
        validation_alias=AliasChoices("BOT_TO_SUPPORT_HUB_TOKEN", "BOT_WEBHOOK_TOKEN"),
    )
    # Where the bot's own API lives (PROPOSED contract, POST /internal/v1/tag/messages;
    # must be verified against the actual bot implementation, D-028).
    bot_internal_base_url: str = Field(
        default="http://localhost:8080",
        validation_alias=AliasChoices(
            "MATTERMOST_BOT_INTERNAL_BASE_URL", "BOT_INTERNAL_BASE_URL"
        ),
    )
    # Optional service token for Support Hub -> bot outbound calls (PROPOSED;
    # empty means no Authorization header until the real bot contract is known).
    support_hub_to_bot_token: str = Field(
        default="",
        validation_alias=AliasChoices(
            "SUPPORT_HUB_TO_BOT_TOKEN", "SUPPORT_HUB_TO_BOT_TOKEN_LOCAL"
        ),
    )
    # Stage 9 (owner request 2026-11-13): direct Mattermost/Tag integration.
    # When tag_direct_mode is on, Support Hub talks to the Mattermost API
    # itself: inbound via the WebSocket event stream, outbound via
    # POST /api/v4/posts. The webhook path (above) stays available.
    # The token is a secret: lives in .env (outside git), never logged.
    tag_direct_mode: bool = Field(
        default=False,
        validation_alias=AliasChoices("TAG_DIRECT_MODE"),
    )
    mattermost_base_url: str = Field(
        default="",
        validation_alias=AliasChoices("MATTERMOST_BASE_URL"),
    )
    mattermost_bot_token: str = Field(
        default="",
        validation_alias=AliasChoices("MATTERMOST_BOT_TOKEN"),
    )
    # D-031 auto-assignment: a new ticket goes to the active operator with the
    # fewest non-closed tickets (least-loaded). Off by default; enabled in dev.
    auto_assign_enabled: bool = Field(
        default=False, validation_alias=AliasChoices("AUTO_ASSIGN_ENABLED")
    )
    # P-28 (PROPOSED): tag each new ticket with the source Tag channel /
    # service name (the bot already passes channel_name). Off by default.
    auto_tag_from_channel: bool = Field(
        default=False, validation_alias=AliasChoices("AUTO_TAG_FROM_CHANNEL")
    )

    # Stage 6: RAG Assistant Gateway (real contract D-043, owner-provided
    # 2026-11-10): synchronous HTTP, X-API-Key + X-User-Id headers, no
    # callbacks. The gateway keeps its own context; we never send history.
    ai_gateway_base_url: str = Field(
        default="https://ai-gateway.invalid",
        validation_alias=AliasChoices(
            "AI_ORCHESTRATOR_BASE_URL", "AI_GATEWAY_BASE_URL"
        ),
    )
    # The API key is issued by the gateway integration team, lives outside git.
    ai_gateway_api_key: str = Field(
        default="",
        validation_alias=AliasChoices("SUPPORT_HUB_TO_AI_TOKEN", "AI_GATEWAY_API_KEY"),
    )
    # Contract §5: LLM answers take 30-60 s; client timeout MUST be >= 130 s.
    ai_gateway_timeout_seconds: float = 130.0
    # Trigger codes (D-043 §7). Codes can be rotated on the gateway side; the
    # integration team must be notified in advance - update these then.
    ai_trigger_resolved_code: str = "hnQRDemsuPZY"
    ai_trigger_operator_code: str = "tY7Ve077FyZR1"
    # Follow-up "15+10" (owner request 2026-12-08, orchestrator tech doc):
    # 15 minutes of user silence after an AI answer -> the "решена?" prompt;
    # 10 more minutes of silence -> the ticket auto-closes (ai_auto_resolved).
    ai_followup_question_seconds: int = 900
    ai_followup_close_seconds: int = 600

    # Owner request (2026-12-08): after a score, the review text is awaited
    # for this long; a later user message starts a NEW dialog instead of
    # being swallowed as a week-late "review".
    rating_review_window_minutes: int = 60

    # Stage 7: operator workspace authentication (docs/08 §1). Target is
    # Keycloak OIDC (Q-09: issuer/client unknown yet); pass 1 uses a shared
    # dev token + email header, local environment only. Local-only default.
    operator_dev_token: str = "CHANGE_ME_LOCAL_ONLY_OPERATOR_TOKEN"
    # When set (corporate env), operator endpoints demand real OIDC and
    # dev-token auth is refused (fail-closed, see app/auth/operators.py).
    keycloak_issuer_url: str = Field(
        default="", validation_alias=AliasChoices("OIDC_ISSUER_URL", "KEYCLOAK_ISSUER_URL")
    )
    keycloak_client_id: str = Field(
        default="support-hub", validation_alias=AliasChoices("OIDC_CLIENT_ID", "KEYCLOAK_CLIENT_ID")
    )

    # Stage 7 pass 2: direct LDAP/AD authentication (D-047, owner-proven
    # module). HTTP Basic on POST /api/v1/operator/auth/session only; the
    # session token (Redis, TTL) is used everywhere else (REST + WS).
    # Group semantics follow the proven module: EMPTY operator group DN =
    # any domain user gets OPERATOR; empty admin group DN = nobody via LDAP.
    # Several DNs per group are allowed, ';'-separated (commas are part of a
    # DN). Groups only PROMOTE (D-048); demotion is admin-panel-only.
    ldap_enabled: bool = False
    ldap_host: str = "adldap.corp.tander.ru"
    ldap_port: int = 636  # LDAPS; plain 389 is not used
    ldap_domain: str = "corp.tander.ru"
    ldap_base_dn: str = "DC=corp,DC=tander,DC=ru"
    ldap_group_operator_dn: str = Field(
        default="", validation_alias=AliasChoices("LDAP_GROUP_OPERATOR_DN", "LDAP_GROUP_DN")
    )
    ldap_group_admin_dn: str = ""
    # Optional SUPERVISOR group (D-048): empty DN = SUPERVISOR is assigned
    # manually via the admin panel and is never demoted by LDAP login.
    ldap_group_supervisor_dn: str = ""
    # ldap3 2.9 constraint: timeout MUST be int (float raises TypeError).
    ldap_timeout_seconds: int = 10
    # Wildcard search over the whole domain tree is slower than a single-user
    # read (owner's live AD timed out at 10 s); searches get their own budget.
    ldap_search_timeout_seconds: int = 30
    # Service account for AD READS (employee card: groups, password date,
    # photo — P-29). The auth path binds under the user's own credentials and
    # cannot read arbitrary users; without a service account the AD card is
    # unavailable (the UI hides the block). Stored outside git (D-046).
    ldap_service_user_dn: str = ""
    ldap_service_password: str = ""
    # AD card cache TTL: a fresh copy serves reads without touching AD; the
    # photo of a user who changed it in AD refreshes within this window.
    ad_info_ttl_seconds: int = 86400
    # Dev preview only: serve a synthetic employee card + photo when the AD
    # service account is not configured, so the UI can be demoed without AD.
    ad_demo: bool = False
    # Corp proxy serves a certificate chain without the intermediate in the
    # standard bundles: verification is off until the corp root CA is added
    # (set ldap_ca_cert_file to enforce CERT_REQUIRED).
    ldap_tls_verify: bool = False
    ldap_ca_cert_file: str = ""
    # DEPRECATED (stage B, 2026-12-11): rating buttons are native now — the
    # URL is built from tag_helped_button_base_url with an HMAC signature,
    # and /rating accepts the signature. This field is kept only so old
    # .env files do not break; it is no longer read by the code.
    tag_rating_button_url: str = ""
    # Orchestrator stats export (tech doc v1.0, 2026-12-11): static Bearer
    # token for GET /api/v1/integrations/stats/*. Issued outside email;
    # empty = the endpoints answer 401 (feature off).
    orchestrator_stats_token: str = ""
    # Push of dialog status snapshots to the orchestrator dashboard (tech doc
    # v1.1, 2026-12-11): the worker POSTs the full snapshot on every dialog
    # state change; retries are the outbox mechanics. Empty URL/token =
    # push disabled (events are consumed without delivery; backfill via the
    # pull endpoints).
    stats_push_url: str = ""
    stats_push_token: str = ""
    # TLS: httpx verifies against its bundled CAs, which do not include the
    # corporate root CA. Point this to a PEM file with the corp CA (or the
    # system bundle) on the VM; empty = default certifi verification.
    stats_push_ca_file: str = ""
    tag_helped_button_base_url: str = Field(
        default="", validation_alias=AliasChoices("TAG_HELPED_BUTTON_BASE_URL")
    )
    # Break-glass account for AD outages (stored in the vault, not in git).
    auth_local_user: str = ""
    auth_local_pass: str = ""
    auth_session_ttl_seconds: int = 86400  # fixed 24 h for all operators
    auth_cache_ttl_seconds: int = 900  # successful logins, in-process
    # Rate limiter key is the LOGIN (proxy-safe behind nginx without
    # trusting X-Forwarded-For): N failed sign-ins for one account -> 403.
    auth_rate_limit_max: int = 20
    auth_rate_limit_window_seconds: int = 300


@lru_cache
def get_settings() -> Settings:
    """Return cached settings; raises on invalid environment at first access."""
    return Settings()  # populated from environment
