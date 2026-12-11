"""SQLAlchemy models. Import registers all tables on Base.metadata."""

from app.models.ai_handoff import AiHandoff, HandoffReason
from app.models.ai_run import AiProcessingRun, AiRunStatus
from app.models.attachment import MessageAttachment
from app.models.audit import AuditActorType, AuditLog
from app.models.base import Base
from app.models.category import TicketCategory
from app.models.channel import Channel
from app.models.conversation import (
    Conversation,
    ConversationSession,
    DialogMode,
    SessionStatus,
)
from app.models.dialog_participant import DialogParticipant
from app.models.dialog_participation_period import DialogParticipationPeriod
from app.models.file_deletion import FileDeletion
from app.models.helped_offer import HelpedOffer
from app.models.kb_article import (
    KbArticle,
    KbArticleLink,
    KbArticleLock,
    KbArticleVersion,
    KbAttachment,
    KbFolder,
)
from app.models.message import (
    Message,
    MessageAuthorType,
    MessageDeliveryState,
)
from app.models.note import InternalNote
from app.models.notification import Notification, NotificationRecipientState
from app.models.operator import Operator, OperatorRole, PresenceStatus
from app.models.operator_presence import OperatorPresenceLog
from app.models.outbox import (
    IntegrationEvent,
    IntegrationEventStatus,
    OutboxEvent,
    OutboxStatus,
)
from app.models.tag import Tag, TicketTag
from app.models.ticket import Ticket, TicketStatus
from app.models.ticket_completion_snapshot import TicketCompletionSnapshot
from app.models.ticket_history import TicketHistoryKind, TicketStatusHistory
from app.models.ticket_rating import TicketRating
from app.models.user import CorporateAccount, User, UserIdentity
from app.models.user_interaction_rating import UserInteractionRating

__all__ = [
    "AiHandoff",
    "AiProcessingRun",
    "AiRunStatus",
    "AuditActorType",
    "AuditLog",
    "Base",
    "Channel",
    "Conversation",
    "ConversationSession",
    "CorporateAccount",
    "DialogMode",
    "DialogParticipant",
    "DialogParticipationPeriod",
    "TicketCompletionSnapshot",
    "FileDeletion",
    "HandoffReason",
    "HelpedOffer",
    "IntegrationEvent",
    "IntegrationEventStatus",
    "InternalNote",
    "KbArticle",
    "KbArticleLink",
    "KbArticleLock",
    "KbArticleVersion",
    "KbAttachment",
    "KbFolder",
    "Message",
    "MessageAttachment",
    "MessageAuthorType",
    "MessageDeliveryState",
    "Notification",
    "NotificationRecipientState",
    "Operator",
    "OperatorRole",
    "OperatorPresenceLog",
    "PresenceStatus",
    "OutboxEvent",
    "OutboxStatus",
    "SessionStatus",
    "Tag",
    "Ticket",
    "TicketCategory",
    "TicketHistoryKind",
    "TicketRating",
    "TicketStatus",
    "TicketStatusHistory",
    "TicketTag",
    "User",
    "UserIdentity",
    "UserInteractionRating",
]
