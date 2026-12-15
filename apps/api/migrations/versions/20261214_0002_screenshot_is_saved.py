"""screenshot is_saved permanent keep

Revision ID: 20261214_0002
Revises: 20241125_0001
Create Date: 2026-12-14

"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "20261214_0002"
down_revision: Union[str, None] = "20241125_0001"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column(
        "screenshot_records",
        sa.Column("is_saved", sa.Boolean(), server_default=sa.text("false"), nullable=False),
    )
    op.add_column(
        "screenshot_records",
        sa.Column("saved_at", sa.DateTime(timezone=True), nullable=True),
    )
    op.create_index(
        "ix_screenshot_records_is_saved",
        "screenshot_records",
        ["is_saved"],
    )


def downgrade() -> None:
    op.drop_index("ix_screenshot_records_is_saved", table_name="screenshot_records")
    op.drop_column("screenshot_records", "saved_at")
    op.drop_column("screenshot_records", "is_saved")
