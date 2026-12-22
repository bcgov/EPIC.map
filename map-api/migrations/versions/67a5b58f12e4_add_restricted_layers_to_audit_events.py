"""add restricted_layers to app.audit_events

Revision ID: 67a5b58f12e4
Revises: 3256cb21eddf
Create Date: 2026-12-22 00:00:00.000000

The restricted layers a request reached, so a Select area search of PIP is audited like a PIP tile.
"""
from alembic import op


# revision identifiers, used by Alembic.
revision = '67a5b58f12e4'
down_revision = '3256cb21eddf'
branch_labels = None
depends_on = None


def upgrade():
    # Null for a request that reached none, and for every row before this one.
    op.execute("""
        ALTER TABLE app.audit_events
            ADD COLUMN restricted_layers varchar(200)[]
    """)


def downgrade():
    op.execute("""
        ALTER TABLE app.audit_events
            DROP COLUMN IF EXISTS restricted_layers
    """)
