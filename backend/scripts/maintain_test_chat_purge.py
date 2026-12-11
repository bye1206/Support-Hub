import argparse
import os
import subprocess
from datetime import datetime
from pathlib import Path

from dotenv import load_dotenv
from sqlalchemy.engine import make_url

from app.config import Settings

ROOT = Path(__file__).resolve().parents[2]
PREVIEW = ROOT / "deploy" / "preview_test_data_before_2026-12-08.sql"
PURGE = ROOT / "deploy" / "purge_test_data_before_2026-12-08.sql"


def _connection() -> tuple[dict[str, str], str]:
    env_file = ROOT / ".env"
    if not env_file.is_file():
        raise ValueError("Support Hub environment file is missing")
    load_dotenv(env_file)
    url = make_url(Settings().database_url)
    if url.database != "support_hub" or not url.username or not url.password:
        raise ValueError("This maintenance tool requires the production support_hub database")
    env = {
        **os.environ,
        "PGHOST": url.host or "127.0.0.1",
        "PGPORT": str(url.port or 5432),
        "PGUSER": url.username,
        "PGPASSWORD": url.password,
        "PGDATABASE": url.database,
    }
    return env, url.database


def main() -> None:
    parser = argparse.ArgumentParser()
    command = parser.add_subparsers(dest="action", required=True)
    command.add_parser("preview")
    command.add_parser("backup")
    purge = command.add_parser("purge")
    purge.add_argument("--expected-count", type=int, required=True)
    purge.add_argument("--expected-active-count", type=int, required=True)
    purge.add_argument("--backup-file", type=Path, required=True)
    args = parser.parse_args()
    env, database = _connection()
    if args.action == "backup":
        destination = Path.home() / (
            f"support_hub_before_purge_{datetime.now().strftime('%Y%m%d_%H%M%S')}.dump"
        )
        if not destination.parent.is_dir():
            raise ValueError("Backup parent directory does not exist")
        if destination.exists():
            raise ValueError("A backup with this timestamp already exists")
        subprocess.run(
            ["pg_dump", "-Fc", "--file", str(destination)], env=env, check=True
        )
        if not destination.is_file() or destination.stat().st_size < 1024:
            raise ValueError("Database backup is missing or unexpectedly small")
        subprocess.run(["pg_restore", "--list", str(destination)], env=env, check=True,
                       stdout=subprocess.DEVNULL)
        print(f"Database backup verified: {destination} ({destination.stat().st_size} bytes)")
        return
    script = PREVIEW if args.action == "preview" else PURGE
    if not script.is_file():
        raise ValueError(f"SQL script is missing: {script}")
    command_line = ["psql", "-X", "-P", "pager=off", "-v", "ON_ERROR_STOP=1"]
    if args.action == "purge":
        if args.expected_count < 0 or args.expected_active_count < 0:
            raise ValueError("Expected counts cannot be negative")
        backup = args.backup_file.resolve()
        if not backup.is_file() or backup.stat().st_size < 1024:
            raise ValueError("A verified database backup is required")
        subprocess.run(["pg_restore", "--list", str(backup)], env=env, check=True,
                       stdout=subprocess.DEVNULL)
        command_line.extend([
            "-v", f"expected_database={database}",
            "-v", f"expected_count={args.expected_count}",
            "-v", f"expected_active_count={args.expected_active_count}",
        ])
    command_line.extend(["-f", str(script)])
    subprocess.run(command_line, env=env, check=True)


if __name__ == "__main__":
    main()
