from datetime import datetime

from sqlalchemy import DateTime, Index, Integer, String, func, text
from sqlalchemy.orm import Mapped, mapped_column

from app.models.attachment import MessageAttachment
from app.models.base import Base
from app.models.kb_article import KbArticle, KbAttachment


class FileDeletion(Base):
    __tablename__ = "file_deletions"
    __table_args__ = (Index("ix_file_deletions_due", "next_attempt_at", "storage_key"),)

    storage_key: Mapped[str] = mapped_column(String(64), primary_key=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )
    next_attempt_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )
    attempts: Mapped[int] = mapped_column(Integer, nullable=False, server_default="0")
    reason: Mapped[str] = mapped_column(String(40), nullable=False)
    last_error: Mapped[str | None] = mapped_column(String(100), nullable=True)


Index(
    "ix_attachments_pending_age", MessageAttachment.created_at, MessageAttachment.id,
    postgresql_where=text("message_id IS NULL"),
)
Index("ix_attachments_storage_key", MessageAttachment.storage_key)
Index("ix_kb_attachments_storage_key", KbAttachment.storage_key)
Index("ix_kb_attachments_article", KbAttachment.article_id)
Index(
    "ix_kb_articles_deleted_age", KbArticle.deleted_at, KbArticle.id,
    postgresql_where=text("deleted_at IS NOT NULL"),
)
