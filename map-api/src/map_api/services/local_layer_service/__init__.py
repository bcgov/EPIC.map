# Copyright © 2024 Province of British Columbia
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.
"""Layers we host ourselves, served as vector tiles.

Most of the catalogue is a WMS raster the browser fetches without this API in
the path. A few layers cannot be reached that way and arrive as files instead.

The trade: a warehouse raster arrives symbolised and matches iMap by
construction, where a vector tile is drawn by the client - which is why the
.lyrx has to be translated, and why the style travels with the data.
"""

import math
from typing import NamedTuple, Optional

from flask import current_app
from sqlalchemy import text

from map_api.models.db import db
from map_api.services.layer_access_service import LayerAccessService
from map_api.utils.constant import BC_EXTENT, LIVE_EXTENT_MARGIN_DEGREES, LIVE_OUTLINE_SIMPLIFY_METRES

from .live import BCGW_SRID, PipReader


class LocalLayer(NamedTuple):
    """A layer this application hosts, and where its rows live."""

    table: str
    mvt_layer: str
    # Repeated per feature per tile, so kept to what drawing and identifying
    # need: what the style matches on, and the key to ask for the rest.
    properties: tuple
    # The column a feature is addressed by, for the detail endpoint.
    key: str
    # The columns read for one feature: what the detail endpoint returns where
    # it serves this layer, and what the load history diffs either way. Per
    # layer, not shared: these are interpolated, so they must be ours by
    # construction rather than merely look safe.
    detail_columns: tuple
    # Whether /features/<key> can answer for this layer. False where no
    # response schema describes it yet: LocalLayerFeatureSchema whitelists one
    # layer's fields on purpose, and dumping another through it answers with
    # the bounds and nothing else.
    serves_feature_detail: bool = False
    # Names a feature in What's here.
    name_column: Optional[str] = None
    # Whether its custodian limits who may see it. Enforced under RESTRICT_LAYER_ACCESS.
    access_controlled: bool = False
    # Set by layer_for where this environment reads the layer from the BCGW.
    live_reader: Optional[type] = None


PIP_OBJECT_NAME = 'WHSE_ADMIN_BOUNDARIES.PIP_CONSULTATION_AREAS_SP'

# A registry rather than a pattern: the table name reaches SQL, so it must be
# one of ours by construction and not merely one that looks safe.
LOCAL_LAYERS = {
    PIP_OBJECT_NAME: LocalLayer(
        table='cache.pip_consultation_areas',
        mvt_layer='pip_consultation_areas',
        # No organization_type: 21 of 298 areas have contacts of more than
        # one type, so it describes a contact, not the area.
        properties=('cnsltn_area_guid', 'cnsltn_area_name', 'contact_count'),
        key='cnsltn_area_guid',
        serves_feature_detail=True,
        name_column='cnsltn_area_name',
        access_controlled=True,
        # Everything the ingest carried, which is no longer everything the
        # extract holds: the contacts blob is cut down to the fields the popup
        # draws, and LocalContactSchema whitelists them again before the
        # response goes out.
        detail_columns=(
            'cnsltn_area_guid',
            'cnsltn_area_name',
            'cnsltn_area_label',
            'cnsltn_area_mapsource',
            'cnsltn_area_verified_ind',
            'cnsltn_area_low_confidence_ind',
            'cnsltn_area_sensitivity',
            'cnsltn_area_asserted_agg_ind',
            'cnsltn_area_update_date',
            'contact_type',
            'feature_code',
            'feature_area_sqm',
            'feature_length_m',
            'contact_count',
            'contacts',
        ),
    ),
    'EAO.PROJECT_DATA': LocalLayer(
        table='cache.eao_project_data',
        mvt_layer='eao_project_data',
        # style_category because the style matches on it; track_id because the
        # panel filters a project's features without a round trip.
        properties=('feature_id', 'label', 'style_category', 'track_id'),
        key='feature_id',
        detail_columns=(
            'feature_id',
            'source_layer',
            'style_category',
            'is_amendment',
            'is_footprint',
            'track_id',
            'project_name',
            'proponent',
            'label',
            'comment',
            'category',
            'subcategory',
            'component_type',
            'amendment_number',
            'source_of_spatial',
            'gis_adjusted',
            'gis_comment',
            'sensitive',
            'data_restriction',
            'date_received',
            'engage_id',
            'from_engage',
        ),
    ),
}

EAO_OBJECT_NAME = 'EAO.PROJECT_DATA'

# Layers that can be read from the BCGW instead of our copy, under LIVE_BCGW_LAYERS.
LIVE_READERS = {PIP_OBJECT_NAME: PipReader}

# What every hosted table's geometry is stored in.
HOSTED_SRID = 3857

# Hosted layers behind a config flag; any other is always served.
LAYER_FLAGS = {PIP_OBJECT_NAME: 'SHOW_PIP_LAYER'}


def is_access_checked(object_name: str) -> bool:
    """Whether this hosted layer is limited to certain users in this environment."""
    layer = LOCAL_LAYERS.get(object_name)
    return bool(layer and layer.access_controlled and current_app.config.get('RESTRICT_LAYER_ACCESS'))


def is_hidden(object_name: str) -> bool:
    """Whether this hosted layer is switched off here, or not for the signed-in user."""
    flag = LAYER_FLAGS.get(object_name)
    if flag is not None and not current_app.config.get(flag):
        return True
    return is_access_checked(object_name) and not LayerAccessService.may_view(object_name)


def is_live(object_name: str) -> bool:
    """Whether this layer is read from the BCGW in this environment."""
    return object_name in (current_app.config.get('LIVE_BCGW_LAYERS') or [])


def validate_live_layers(config) -> None:
    """Refuse to start with a live layer that cannot be read, or that anyone could read."""
    for object_name in config.get('LIVE_BCGW_LAYERS') or []:
        if object_name not in LIVE_READERS:
            raise ValueError(f'LIVE_BCGW_LAYERS names {object_name}, which cannot be read live.')
        if LOCAL_LAYERS[object_name].access_controlled and not config.get('RESTRICT_LAYER_ACCESS'):
            raise ValueError(f'{object_name} cannot be read live unless RESTRICT_LAYER_ACCESS is on.')


# Integer units per tile side. 4096 is what every renderer assumes.
MVT_EXTENT = 4096

# How far outside the tile to include geometry. At eight units per screen
# pixel a 4px stroke is 32 units wide, and without this every tile seam draws
# as a visible line.
MVT_BUFFER = 64

# Below this, tiles use the simplified geometry: at z6 the full 1.5 million
# vertices are read only to be snapped onto the same integers.
GENERALIZED_BELOW_ZOOM = 9

# The deepest zoom tiles are generated for. Above it the client overzooms,
# which is indistinguishable at these stroke widths and the main lever on how
# much work a pan costs.
MAX_TILE_ZOOM = 12


def _is_near_bc(z: int, x: int, y: int) -> bool:
    """Whether a tile could hold anything, so the rest of the world is not asked for."""
    side = 2 ** z
    west, east = (column / side * 360 - 180 for column in (x, x + 1))
    north, south = (
        math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * row / side)))) for row in (y, y + 1)
    )
    margin = LIVE_EXTENT_MARGIN_DEGREES
    return (
        west <= BC_EXTENT[2] + margin and east >= BC_EXTENT[0] - margin and
        south <= BC_EXTENT[3] + margin and north >= BC_EXTENT[1] - margin
    )


class LocalLayerService:
    """Reads vector tiles and styles out of the cache schema."""

    @staticmethod
    def layer_for(object_name: str) -> Optional[LocalLayer]:
        """Return the layer registered under `object_name`, or None if unknown or hidden."""
        if is_hidden(object_name):
            return None
        layer = LOCAL_LAYERS.get(object_name)
        if layer and is_live(object_name):
            return layer._replace(live_reader=LIVE_READERS[object_name])
        return layer

    @classmethod
    def tile(cls, layer: LocalLayer, z: int, x: int, y: int) -> bytes:
        """Build a Mapbox Vector Tile for one tile address.

        Empty when the tile holds no features, which is most of the world.
        """
        if layer.live_reader:
            return cls._live_tile(layer, z, x, y)

        # Coalesced, not switched: there is nothing useful to simplify a point
        # to, so a mixed layer's geom_generalized is null and swapping the
        # column wholesale would draw no points at all.
        geometry = (
            'coalesce(a.geom_generalized, a.geom)'
            if z < GENERALIZED_BELOW_ZOOM else 'a.geom'
        )
        return cls._encode(layer, layer.table, geometry, {'z': z, 'x': x, 'y': y})

    @classmethod
    def _live_tile(cls, layer: LocalLayer, z: int, x: int, y: int) -> bytes:
        """Build a tile from the BCGW. Nothing below the zoom that needs a simplified copy."""
        if z < GENERALIZED_BELOW_ZOOM or not _is_near_bc(z, x, y):
            return b''

        address = {'z': z, 'x': x, 'y': y}
        # Segmentized because a straight tile edge is a curve in Albers.
        box = db.session.execute(
            text(f"""
                SELECT ST_XMin(env) AS xmin, ST_YMin(env) AS ymin, ST_XMax(env) AS xmax, ST_YMax(env) AS ymax
                FROM (
                    SELECT ST_Transform(ST_Segmentize(tile, ST_Perimeter(tile) / 32), {BCGW_SRID}) AS env
                    FROM ST_TileEnvelope(:z, :x, :y, margin => :margin) AS tile
                ) AS projected
            """),
            {**address, 'margin': MVT_BUFFER / MVT_EXTENT},
        ).mappings().one()

        areas = layer.live_reader.areas_in_box(**box)
        if not areas:
            return b''

        columns = ', '.join(layer.properties)
        source = f"""(
            SELECT ST_Transform(ST_GeomFromWKB(shape, {BCGW_SRID}), {HOSTED_SRID}) AS geom, {columns}
            FROM unnest(:shape, {', '.join(f':{name}' for name in layer.properties)}) AS r (shape, {columns})
        )"""
        arrays = {name: [area[name] for area in areas] for name in ('shape', *layer.properties)}
        return cls._encode(layer, source, 'a.geom', {**address, **arrays})

    @staticmethod
    def _encode(layer: LocalLayer, source: str, geometry: str, params: dict) -> bytes:
        """Encode the rows of `source`, SQL of ours, as one tile."""
        properties = ', '.join(f'a.{name}' for name in layer.properties)

        # Interpolated from LOCAL_LAYERS above, never the request. The tile
        # address is bound.
        statement = text(f"""
            WITH bounds AS (
                SELECT ST_TileEnvelope(:z, :x, :y) AS env
            ),
            mvtgeom AS (
                SELECT ST_AsMVTGeom({geometry}, bounds.env,
                                    {MVT_EXTENT}, {MVT_BUFFER}, true) AS geom,
                       {properties}
                FROM {source} a, bounds
                -- The full geometry even when the simplified copy is
                -- encoded: simplification never expands an envelope, and this
                -- is the column the GiST index is on.
                WHERE a.geom && bounds.env
            )
            SELECT ST_AsMVT(mvtgeom.*, :mvt_layer, {MVT_EXTENT}, 'geom')
            FROM mvtgeom
            WHERE geom IS NOT NULL
        """)

        result = db.session.execute(
            statement, {**params, 'mvt_layer': layer.mvt_layer}
        ).scalar()

        # psycopg2 hands back a memoryview, which Flask will not serialise.
        return bytes(result) if result else b''

    @classmethod
    def feature(cls, layer: LocalLayer, feature_key: str) -> Optional[dict]:
        """Return one feature's full record, contacts and all.

        The tile carries only the style's fields plus this key, so this is how
        the panel gets from a boundary to the nation's contacts.
        """
        if layer.live_reader:
            return cls._live_feature(layer, feature_key)

        columns = ', '.join(layer.detail_columns)

        # The extent in degrees, which is what the client points the camera
        # with. Computed here rather than carried in the tile: a tile clips
        # geometry at its own edge, so a feature spanning several of them has no
        # extent the client could work out from what it was drawn.
        bounds = (
            'ARRAY['
            'ST_XMin(envelope), ST_YMin(envelope), '
            'ST_XMax(envelope), ST_YMax(envelope)'
            '] AS bounds'
        )

        # Interpolated from the registry, never the request;
        # the key itself is bound.
        statement = text(f"""
            SELECT {columns}, {bounds}
            FROM (
                SELECT *, ST_Envelope(ST_Transform(geom, 4326)) AS envelope
                FROM {layer.table}
                WHERE {layer.key} = :feature_key
            ) AS feature
        """)

        row = db.session.execute(
            statement, {'feature_key': feature_key}
        ).mappings().first()

        return dict(row) if row else None

    @staticmethod
    def _live_feature(layer: LocalLayer, feature_key: str) -> Optional[dict]:
        """Return one BCGW record, measured here. Only its shape is sent to Postgres."""
        record = layer.live_reader.record(feature_key)
        if record is None:
            return None

        measured = db.session.execute(
            text(f"""
                SELECT ST_Area(CAST(geom AS geography)) AS feature_area_sqm,
                       ST_Perimeter(CAST(geom AS geography)) AS feature_length_m,
                       ARRAY[ST_XMin(geom), ST_YMin(geom), ST_XMax(geom), ST_YMax(geom)] AS bounds
                FROM (SELECT ST_Transform(ST_GeomFromWKB(:shape, {BCGW_SRID}), 4326) AS geom) AS feature
            """),
            {'shape': record.pop('shape')},
        ).mappings().one()
        return {**record, **measured}

    @classmethod
    def intersecting(cls, layer: 'LocalLayer', selection, limit: int) -> tuple:
        """Return (features, matched) touching the selected features."""
        if layer.live_reader:
            return cls._live_intersecting(layer, selection, limit)

        # Interpolated from the registry; the ids are bound.
        statement = text(f"""
            WITH picked AS ({selection.geometries(HOSTED_SRID)})
            SELECT a.{layer.key} AS id, a.{layer.name_column} AS name,
                   count(*) OVER () AS matched
            FROM {layer.table} a
            WHERE EXISTS (SELECT 1 FROM picked p WHERE ST_Intersects(a.geom, p.geom))
            ORDER BY a.{layer.name_column}, a.{layer.key}
            LIMIT :limit
        """)
        rows = db.session.execute(
            statement, {**selection.params, 'limit': limit}
        ).mappings().all()

        features = [
            {'id': str(row['id']), 'name': row['name'], 'properties': []}
            for row in rows
        ]
        return features, rows[0]['matched'] if rows else 0

    @staticmethod
    def _live_intersecting(layer: LocalLayer, selection, limit: int) -> tuple:
        # Oracle wants valid, flat, counterclockwise shapes.
        outline = db.session.execute(
            text(f"""
                WITH picked AS ({selection.geometries(BCGW_SRID)})
                SELECT ST_AsText(ST_ForcePolygonCCW(ST_Union(ST_MakeValid(
                    ST_SimplifyPreserveTopology(ST_Force2D(geom), :tolerance)))), 2)
                FROM picked
            """),
            {**selection.params, 'tolerance': LIVE_OUTLINE_SIMPLIFY_METRES},
        ).scalar()
        if outline is None:
            return [], 0

        found = layer.live_reader.touching(outline)
        return [{**area, 'properties': []} for area in found[:limit]], len(found)

    @staticmethod
    def selection_outline(selection, tolerance: float) -> Optional[str]:
        """Return the selected features as WKT in degrees, simplified by `tolerance` metres."""
        return db.session.execute(
            text(f"""
                WITH picked AS ({selection.geometries(HOSTED_SRID)})
                SELECT ST_AsText(ST_Transform(
                    ST_SimplifyPreserveTopology(ST_Collect(geom), :tolerance), 4326
                ), 6)
                FROM picked
            """),
            {**selection.params, 'tolerance': tolerance},
        ).scalar()

    @staticmethod
    def last_updated(object_name: str):
        """Return the served delivery's own date, or None."""
        if is_live(object_name):
            return LIVE_READERS[object_name].last_updated()

        # Same digest, same date, so a later skip can date an older load.
        return db.session.execute(
            text("""
                SELECT source_updated_date
                FROM cache.local_layer_loads
                WHERE object_name = :object_name
                  AND source_updated_date IS NOT NULL
                  AND source_digest = (
                      SELECT source_digest
                      FROM cache.local_layer_loads
                      WHERE object_name = :object_name AND status = 'loaded'
                      ORDER BY loaded_date DESC
                      LIMIT 1
                  )
                ORDER BY loaded_date DESC
                LIMIT 1
            """),
            {'object_name': object_name},
        ).scalar()

    @staticmethod
    def style(object_name: str) -> Optional[dict]:
        """Return the MapLibre style the ingest stored for this layer.

        An ordered list of specs, not one paint bag: a translucent polygon
        takes a fill and a line. None where rows loaded but no style did,
        which is a half-finished ingest rather than a missing layer.
        """
        row = db.session.execute(
            text("""
                SELECT style, manifest
                FROM cache.local_layer_styles
                WHERE object_name = :object_name
            """),
            {'object_name': object_name},
        ).first()

        if row is None:
            return None

        style, manifest = row
        style = style or {}
        min_zoom = (style.get('source') or {}).get('minZoom')
        if is_live(object_name):
            min_zoom = max(min_zoom or 0, GENERALIZED_BELOW_ZOOM)
        # Snake case: the schema renames the keys for the wire, and camelCase
        # here would have marshmallow drop the fields.
        return {
            'source': {
                'min_zoom': min_zoom,
                # Ours, not the style document's.
                'max_zoom': MAX_TILE_ZOOM,
            },
            'layers': [
                {
                    'id': spec.get('id'),
                    'type': spec.get('type'),
                    'source_layer': spec.get('sourceLayer'),
                    'min_zoom': spec.get('minZoom'),
                    'filter': spec.get('filter'),
                    'layout': spec.get('layout') or {},
                    'paint': spec.get('paint') or {},
                }
                for spec in (style.get('layers') or [])
            ],
            'manifest': manifest,
        }
