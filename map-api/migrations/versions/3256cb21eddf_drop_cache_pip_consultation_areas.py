"""drop cache.pip_consultation_areas

Revision ID: 3256cb21eddf
Revises: c61e31a3ead5
Create Date: 2026-12-17 00:00:00.000000

PIP is read live from the BCGW, so the copy goes. Its style row and load history stay.
"""
from alembic import op


# revision identifiers, used by Alembic.
revision = '3256cb21eddf'
down_revision = 'c61e31a3ead5'
branch_labels = None
depends_on = None


def upgrade():
    op.execute('DROP TABLE IF EXISTS cache.pip_consultation_areas_src')
    op.execute('DROP TABLE IF EXISTS cache.pip_consultation_areas')


def downgrade():
    # Empty, as e7c2a91d4f60 made it; the old ingest refills it.
    op.execute("""
        CREATE TABLE cache.pip_consultation_areas (
            cnsltn_area_guid              varchar(32)  PRIMARY KEY,
            cnsltn_area_name              varchar(100) NOT NULL,
            cnsltn_area_label             integer,
            cnsltn_area_mapsource         varchar(100),
            cnsltn_area_verified_ind      varchar(1),
            cnsltn_area_low_confidence_ind varchar(1),
            cnsltn_area_sensitivity       varchar(30),
            cnsltn_area_asserted_agg_ind  varchar(1),
            cnsltn_area_update_date       date,
            contact_type                  varchar(30),
            feature_code                  varchar(10),
            feature_area_sqm              double precision,
            feature_length_m              double precision,
            contact_count                 integer NOT NULL,
            contacts                      jsonb   NOT NULL,
            geom                          geometry(MultiPolygon, 3857) NOT NULL,
            geom_generalized              geometry(MultiPolygon, 3857),
            loaded_date                   timestamp NOT NULL DEFAULT (now() AT TIME ZONE 'utc')
        )
    """)
    op.execute("""
        CREATE INDEX ix_pip_consultation_areas_geom
            ON cache.pip_consultation_areas USING GIST (geom)
    """)
    op.execute("""
        CREATE INDEX ix_pip_consultation_areas_geom_generalized
            ON cache.pip_consultation_areas USING GIST (geom_generalized)
    """)
    op.execute("""
        CREATE INDEX ix_pip_consultation_areas_name
            ON cache.pip_consultation_areas (cnsltn_area_name)
    """)
