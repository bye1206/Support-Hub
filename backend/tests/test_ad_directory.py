import uuid
from datetime import UTC, datetime, timedelta, timezone
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import ldap3
import pytest
from ldap3.core.exceptions import LDAPAttributeError
from ldap3.protocol.formatters.formatters import format_ad_timestamp
from ldap3.protocol.rfc4512 import AttributeTypeInfo
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import Settings
from app.integrations.ad_directory import (
    AdDirectory,
    AdUnavailableError,
    demo_card,
    filetime_to_datetime,
)
from app.repositories.users import UserRepository
from app.services.ad_info import AdInfoService

FILETIME = 133801632001234560
CHANGED_AT = datetime(2025, 1, 1, 0, 0, 0, 123456, tzinfo=UTC)


def test_video_tester_demo_card_has_long_department() -> None:
    assert demo_card("video.tester")["department"] == (
        'Сектор голосовой поддержки клиентов "Магнит-Доставка"'
    )
    assert demo_card("other.user")["department"] == "Департамент ИТ"


@pytest.fixture(autouse=True)
def clean_tables_between_tests() -> None:
    pass


@pytest.fixture
def settings(monkeypatch: pytest.MonkeyPatch) -> Settings:
    settings = Settings.model_construct(
        ldap_host="ad.example.test",
        ldap_base_dn="DC=example,DC=test",
        ldap_domain="example.test",
        ldap_service_user_dn="CN=service,DC=example,DC=test",
        ldap_service_password="test-only",
        ad_demo=False,
    )
    monkeypatch.setattr("app.services.ad_info.get_settings", lambda: settings)
    return settings


@pytest.mark.parametrize(
    "raw, expected",
    [
        (FILETIME, CHANGED_AT),
        (str(FILETIME), CHANGED_AT),
        (str(FILETIME).encode("ascii"), CHANGED_AT),
        (FILETIME + 9, CHANGED_AT),
        (CHANGED_AT, CHANGED_AT),
        (CHANGED_AT.replace(tzinfo=None), CHANGED_AT),
        (
            CHANGED_AT.astimezone(timezone(timedelta(hours=3))),
            CHANGED_AT,
        ),
        (
            CHANGED_AT.astimezone(timezone(timedelta(hours=-7))),
            CHANGED_AT,
        ),
        (116444736000000000, datetime(1970, 1, 1, tzinfo=UTC)),
        (format_ad_timestamp(b"133801632000000000"), CHANGED_AT.replace(microsecond=0)),
    ],
)
def test_filetime_normalizes_to_utc(raw: Any, expected: datetime) -> None:
    result = filetime_to_datetime(raw)
    assert result == expected
    assert result is not None and result.tzinfo is UTC


@pytest.mark.parametrize(
    "raw",
    [
        None,
        True,
        False,
        0,
        "0",
        b"0",
        -1,
        "-1",
        b"-1",
        9223372036854775807,
        "9223372036854775807",
        b"9223372036854775807",
        9223372036854775806,
        10**100,
        str(10**100),
        b"9999999999999999999999999999999999999999",
        datetime.max,
        datetime.max.replace(tzinfo=UTC),
        format_ad_timestamp(b"9223372036854775807"),
        format_ad_timestamp(b"0"),
        datetime(1601, 1, 1),
        datetime.min.replace(tzinfo=timezone(timedelta(hours=3))),
        datetime.max.replace(tzinfo=timezone(timedelta(hours=-3))),
        "",
        "not-a-date",
        "2025-01-01T00:00:00Z",
        "133801632000000000.0",
        b"malformed",
        b"\xff",
        1.5,
        float("inf"),
        float("nan"),
        [],
        {},
    ],
)
def test_filetime_unknown_or_sentinel_returns_none(raw: Any) -> None:
    assert filetime_to_datetime(raw) is None


class FakeAttribute:
    def __init__(self, value: Any) -> None:
        self.values = value if isinstance(value, list) else [value]

    def __str__(self) -> str:
        return str(self.values[0]) if self.values else ""


class FakeEntry:
    def __init__(self, dn: str, **attributes: Any) -> None:
        self.entry_dn = dn
        self.attributes = {key: FakeAttribute(value) for key, value in attributes.items()}

    def __contains__(self, name: str) -> bool:
        return name in self.attributes

    def __getitem__(self, name: str) -> FakeAttribute:
        return self.attributes[name]

    def __getattr__(self, name: str) -> FakeAttribute:
        return self.attributes[name]


class FakeConnection:
    def __init__(self, entry: FakeEntry) -> None:
        self.entry = entry
        self.entries: list[FakeEntry] = []
        self.server = SimpleNamespace(schema=None)
        self.user_attributes: list[str] = []
        self.unbound = False

    def search(self, base: str, query: str, **kwargs: Any) -> bool:
        if "(objectClass=group)" in query:
            self.entries = [
                FakeEntry("CN=Support,DC=example,DC=test", cn="Support", description="Helpdesk")
            ]
        elif kwargs.get("search_scope") == "BASE":
            self.entries = [FakeEntry(base, displayName="Test Manager")]
        else:
            self.user_attributes = list(kwargs["attributes"])
            self.entries = [self.entry]
        return True

    def unbind(self) -> None:
        self.unbound = True


def lookup(
    settings: Settings, monkeypatch: pytest.MonkeyPatch, **attributes: Any
) -> dict[str, Any]:
    values = {
        "sAMAccountName": "test.user",
        "displayName": "Test User",
        "mail": "test.user@example.test",
        "title": "Engineer",
        "department": "Support",
        "company": "Example",
        "telephoneNumber": "1234",
        "manager": "CN=Manager,DC=example,DC=test",
        "userAccountControl": 512,
        "msDS-User-Account-Control-Computed": 0,
        "thumbnailPhoto": b"test-photo",
    }
    values.update(attributes)
    entry = FakeEntry("CN=Test User,DC=example,DC=test", **values)
    conn = FakeConnection(entry)
    directory = AdDirectory(settings)
    monkeypatch.setattr(directory, "_connect", lambda: conn)
    card = directory.get_user_sync("test.user")
    assert conn.unbound
    assert {"mobilepers", "mobile", "pwdLastSet"} <= set(conn.user_attributes)
    assert card is not None
    assert card["login"] == "test.user"
    assert card["full_name"] == "Test User"
    assert card["email"] == "test.user@example.test"
    assert card["title"] == "Engineer"
    assert card["department"] == "Support"
    assert card["company"] == "Example"
    assert card["phone"] == "1234"
    assert card["manager"] == "Test Manager"
    assert card["disabled"] is False
    assert card["locked"] is False
    assert card["groups"] == [{"name": "Support", "description": "Helpdesk"}]
    assert card["has_photo"] is True
    assert card["_photo"] == b"test-photo"
    return card


@pytest.mark.parametrize(
    "attributes, expected",
    [
        ({"mobile": "+10000000001"}, "+10000000001"),
        ({"mobilepers": [], "mobile": "+10000000001"}, "+10000000001"),
        ({"mobilepers": None, "mobile": "+10000000001"}, "+10000000001"),
        ({"mobilepers": "", "mobile": "+10000000001"}, "+10000000001"),
        ({"mobilepers": "  ", "mobile": "+10000000001"}, "+10000000001"),
        ({"mobilepers": "+10000000002", "mobile": "+10000000001"}, "+10000000002"),
        ({"mobilepers": "+10000000002"}, "+10000000002"),
        ({}, ""),
        ({"mobilepers": [], "mobile": []}, ""),
    ],
)
def test_lookup_mobile_preference(
    settings: Settings, monkeypatch: pytest.MonkeyPatch, attributes: dict[str, Any], expected: str
) -> None:
    card = lookup(settings, monkeypatch, **attributes)
    assert card["mobile"] == expected
    assert card["password_changed_at"] is None
    assert card["password_expires_at"] is None


@pytest.mark.parametrize(
    "changed, expiry, expected_changed, expected_expiry",
    [
        (CHANGED_AT, b"133801632001234560", CHANGED_AT, CHANGED_AT),
        (str(FILETIME), 9223372036854775807, CHANGED_AT, None),
        (FILETIME, format_ad_timestamp(b"9223372036854775807"), CHANGED_AT, None),
        (b"malformed", FILETIME, None, CHANGED_AT),
        (FILETIME, b"malformed", CHANGED_AT, None),
        (FILETIME, 9223372036854775806, CHANGED_AT, None),
        ([], [], None, None),
        (format_ad_timestamp(b"0"), 0, None, None),
    ],
)
def test_lookup_keeps_profile_when_password_attribute_is_invalid(
    settings: Settings,
    monkeypatch: pytest.MonkeyPatch,
    changed: Any,
    expiry: Any,
    expected_changed: datetime | None,
    expected_expiry: datetime | None,
) -> None:
    card = lookup(
        settings,
        monkeypatch,
        mobilepers="+10000000002",
        pwdLastSet=changed,
        **{"msDS-UserPasswordExpiryTimeComputed": expiry},
    )
    assert card["password_changed_at"] == expected_changed
    assert card["password_expires_at"] == expected_expiry
    assert card["mobile"] == "+10000000002"
    assert "password_never_expires" not in card


@pytest.mark.parametrize("get_info", [ldap3.OFFLINE_AD_2012_R2, ldap3.NONE])
@pytest.mark.parametrize("custom_mobile", [False, True])
def test_lookup_with_real_ldap3_schema_and_formatters(
    settings: Settings, monkeypatch: pytest.MonkeyPatch, get_info: str, custom_mobile: bool
) -> None:
    server = ldap3.Server("ad.example.test", get_info=get_info)
    if server.schema and custom_mobile:
        server.schema.attribute_types.update(
            AttributeTypeInfo.from_definition(
                [
                    "( 1.3.6.1.4.1.99999.1 NAME 'mobilepers' "
                    "SYNTAX 1.3.6.1.4.1.1466.115.121.1.15 SINGLE-VALUE )"
                ]
            )
        )
    conn = ldap3.Connection(server, client_strategy=ldap3.MOCK_SYNC, check_names=True)
    assert conn.bind()
    attributes: dict[str, Any] = {
        "objectClass": ["person", "user"],
        "objectCategory": "user",
        "sAMAccountName": "test.user",
        "displayName": "Test User",
        "mobile": "+10000000001",
        "pwdLastSet": b"133801632000000000",
        "msDS-UserPasswordExpiryTimeComputed": b"9223372036854775807",
    }
    if custom_mobile:
        attributes["mobilepers"] = "+10000000002"
    conn.strategy.add_entry(
        "CN=Test User,DC=example,DC=test", attributes, validate=False
    )
    if server.schema and not custom_mobile:
        assert "mobilepers" not in server.schema.attribute_types
        with pytest.raises(LDAPAttributeError):
            conn.search(settings.ldap_base_dn, "(objectClass=user)", attributes=["mobilepers"])
    directory = AdDirectory(settings)
    monkeypatch.setattr(directory, "_connect", lambda: conn)
    card = directory.get_user_sync("test.user")
    assert card is not None
    assert card["full_name"] == "Test User"
    assert card["mobile"] == ("+10000000002" if custom_mobile else "+10000000001")
    assert card["password_changed_at"] == CHANGED_AT.replace(microsecond=0)
    assert card["password_expires_at"] is None
    assert not conn.bound


@pytest.mark.anyio
@pytest.mark.parametrize("unavailable", [False, True])
@pytest.mark.parametrize("has_cache", [False, True])
async def test_refresh_distinguishes_empty_mobile_from_unavailable_and_keeps_passwords_live(
    settings: Settings, monkeypatch: pytest.MonkeyPatch, unavailable: bool, has_cache: bool
) -> None:
    user_id = uuid.uuid4()
    user = SimpleNamespace(
        email="test.user@example.test",
        ad_info={"login": "test.user", "mobile": "+10000000001"} if has_cache else None,
        ad_synced_at=CHANGED_AT,
        ad_photo=None,
    )
    users = AsyncMock(spec=UserRepository)
    users.get.return_value = user
    users.list_identities.return_value = [
        SimpleNamespace(external_user_name="test.user", external_user_id=None)
    ]
    directory = AdDirectory(settings)
    get_user = AsyncMock(
        return_value={
            "login": "test.user",
            "mobile": "",
            "password_changed_at": CHANGED_AT,
            "password_expires_at": None,
            "disabled": False,
            "locked": False,
            "groups": [],
        }
    )
    if unavailable:
        get_user.side_effect = AdUnavailableError("test outage")
    monkeypatch.setattr(directory, "get_user", get_user)
    service = AdInfoService(directory=directory, users=users)
    session = AsyncMock(spec=AsyncSession)
    card = await service.get_for_user(session, user_id, force=True)
    assert card["available"] is (has_cache or not unavailable)
    if unavailable:
        assert card["refresh_error"] == "unavailable"
        assert card.get("mobile") == ("+10000000001" if has_cache else None)
        assert user.ad_synced_at == CHANGED_AT
        again = await service.get_for_user(session, user_id, force=True)
        assert again["refresh_error"] == "unavailable"
        assert get_user.await_count == 2
        session.commit.assert_not_awaited()
    else:
        assert "refresh_error" not in card
        assert card["mobile"] == ""
        assert card["password_changed_at"] == CHANGED_AT.isoformat()
        assert card["password_expires_at"] is None
        assert user.ad_info == {"login": "test.user", "mobile": ""}
        session.commit.assert_awaited_once()
        cached = await service.get_for_user(session, user_id)
        assert cached["available"] is True
        assert cached["mobile"] == ""
        assert "password_changed_at" not in cached
        assert "password_expires_at" not in cached
        get_user.assert_awaited_once()
