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
import threading
import time
from contextlib import closing
from typing import NamedTuple, Optional

from flask import current_app
from sqlalchemy import text

from map_api.exceptions import ServiceUnavailableError
from map_api.models.db import db
from map_api.services.audit_service import AuditService
from map_api.services.layer_access_service import ANY_IDIR, LAYER_GROUP_ROOT, LayerAccessService
from map_api.utils.constant import (
    BC_EXTENT, LIVE_BATCH_AREAS, LIVE_BUILD_WAIT_SECONDS, LIVE_CACHE_SECONDS, LIVE_EXTENT_MARGIN_DEGREES,
    LIVE_OUTLINE_SIMPLIFY_METRES, LIVE_PROVINCE_SIMPLIFY_METRES, LIVE_REFRESH_AHEAD_SECONDS, LIVE_RETRY_SECONDS,
    LIVE_TILE_READS, LIVE_TILE_WAIT_SECONDS)

from .live import BCGW_SRID, PipReader
from .live_cache import LiveCache


class LocalLayer(NamedTuple):
    """A layer this application serves, and where its rows live."""

    # None for a layer read live from the BCGW.
    table: Optional[str]
    mvt_layer: str
    # Repeated per feature per tile, so kept to what drawing and identifying
    # need: what the style matches on, and the key to ask for the rest.
    properties: tuple
    # The column a feature is addressed by, for the detail endpoint.
    key: str
    # The columns the load history diffs. Per layer, not shared: these are
    # interpolated, so they must be ours by construction rather than merely
    # look safe.
    detail_columns: tuple
    # Whether /features/<key> can answer for this layer. False where no
    # response schema describes it yet: LocalLayerFeatureSchema whitelists one
    # layer's fields on purpose, and dumping another through it answers with
    # the bounds and nothing else.
    serves_feature_detail: bool = False
    # Who its custodian lets see it: None for every map user, ANY_IDIR, or a
    # Keycloak group under LAYER_GROUP_ROOT.
    viewers: Optional[str] = None
    # Reads the layer from the BCGW, where there is no table here.
    live_reader: Optional[type] = None


PIP_OBJECT_NAME = 'WHSE_ADMIN_BOUNDARIES.PIP_CONSULTATION_AREAS_SP'

# A registry rather than a pattern: the table name reaches SQL, so it must be
# one of ours by construction and not merely one that looks safe.
LOCAL_LAYERS = {
    PIP_OBJECT_NAME: LocalLayer(
        table=None,
        mvt_layer='pip_consultation_areas',
        # No organization_type: 21 of 298 areas have contacts of more than
        # one type, so it describes a contact, not the area.
        properties=('cnsltn_area_guid', 'cnsltn_area_name', 'contact_count'),
        key='cnsltn_area_guid',
        # Named in live.py, which reads them.
        detail_columns=(),
        serves_feature_detail=True,
        viewers=ANY_IDIR,
        live_reader=PipReader,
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

# What every hosted table's geometry is stored in.
HOSTED_SRID = 3857

# Hosted layers behind a config flag; any other is always served.
LAYER_FLAGS = {PIP_OBJECT_NAME: 'SHOW_PIP_LAYER'}


def is_access_checked(object_name: str) -> bool:
    """Whether this hosted layer is limited to certain users."""
    layer = LOCAL_LAYERS.get(object_name)
    return bool(layer and layer.viewers is not None)


def is_hidden(object_name: str) -> bool:
    """Whether this hosted layer is switched off here, or not for the signed-in user."""
    flag = LAYER_FLAGS.get(object_name)
    if flag is not None and not current_app.config.get(flag):
        return True
    return is_access_checked(object_name) and not LayerAccessService.may_view(LOCAL_LAYERS[object_name].viewers)


def _check_viewers():
    """Fail at import on a group rule outside LAYER_GROUP_ROOT, which an app's role grant could remove."""
    for name, layer in LOCAL_LAYERS.items():
        viewers = layer.viewers
        if viewers in (None, ANY_IDIR):
            continue
        parent, _, group = viewers.rpartition('/')
        if parent != LAYER_GROUP_ROOT or not group:
            raise RuntimeError(f'{name} names viewers {viewers!r}, which is not a group under {LAYER_GROUP_ROOT}')


_check_viewers()


# Integer units per tile side. 4096 is what every renderer assumes.
MVT_EXTENT = 4096

# How far outside the tile to include geometry. At eight units per screen
# pixel a 4px stroke is 32 units wide, and without this every tile seam draws
# as a visible line.
MVT_BUFFER = 64

# Below this, tiles use the simplified geometry: at z6 the full 1.5 million
# vertices are read only to be snapped onto the same integers.
GENERALIZED_BELOW_ZOOM = 9

# The shallowest zoom a live layer is drawn at, as PIP's style has it.
LIVE_MIN_ZOOM = 6

# From here live tiles read their areas whole from the BCGW. Below it they are cut from the province
# simplified to LIVE_PROVINCE_SIMPLIFY_METRES: up to about 1.6 px out at zoom 9, 0.8 at zoom 8.
LIVE_FULL_DETAIL_ZOOM = 10

# Per live layer, per pod: one build of its simplified province at a time, and when one last
# failed by time.monotonic(), as tiles answer 503 for LIVE_RETRY_SECONDS after.
_BUILDING = {layer.mvt_layer: threading.Lock() for layer in LOCAL_LAYERS.values() if layer.live_reader}
_BUILD_FAILED: dict = {}
# And the province itself, as (areas, read), so a tile need not fetch and decode it all from Redis.
# Replaced whole, never changed, and dropped when Redis would drop it.
_PROVINCES: dict = {}
# Per pod: full-detail live tiles built at once, as each holds its areas whole until encoded.
_READING = threading.BoundedSemaphore(LIVE_TILE_READS)

UNCACHED_MESSAGE = 'This layer cannot be drawn this far out just now. Please zoom in or try again.'
BUSY_MESSAGE = 'This layer is busy just now. Please try again.'

# Half the width of the web mercator world, in metres.
WEB_MERCATOR_HALF = 20037508.342789244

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


def _tile_box(z: int, x: int, y: int) -> tuple:
    """Return a tile's web mercator west, south, east and north, widened by the buffer it is drawn with."""
    side = 2 * WEB_MERCATOR_HALF / 2 ** z
    west, north = x * side - WEB_MERCATOR_HALF, WEB_MERCATOR_HALF - y * side
    pad = side * MVT_BUFFER / MVT_EXTENT
    return west - pad, north - side - pad, west + side + pad, north + pad


def _province_key(layer: LocalLayer) -> str:
    return f'province/{layer.mvt_layer}'


def _just_failed(layer: LocalLayer) -> bool:
    """Whether a build failed lately: tiles then answer 503 for a while rather than wait out BCGW."""
    failed = _BUILD_FAILED.get(layer.mvt_layer)
    return failed is not None and time.monotonic() - failed < LIVE_RETRY_SECONDS


def _in_memory(layer: LocalLayer) -> Optional[tuple]:
    """Return the province this pod holds, unless it was read LIVE_CACHE_SECONDS ago."""
    held = _PROVINCES.get(layer.mvt_layer)
    return held if held is not None and time.time() - held[1] < LIVE_CACHE_SECONDS else None


def _from_redis(layer: LocalLayer) -> Optional[tuple]:
    """Return the province Redis holds, keeping it in memory."""
    held = LiveCache.get_rows(_province_key(layer))
    if held is not None:
        _hold(layer, held)
    return held


def _hold(layer: LocalLayer, held: tuple) -> None:
    """Keep a province in memory until LIVE_CACHE_SECONDS after its read, as BCGW agreed to."""
    name, read = layer.mvt_layer, held[1]
    # Before the timer, which fires at once on a copy already that old.
    _PROVINCES[name] = held
    timer = threading.Timer(read + LIVE_CACHE_SECONDS - time.time(), _forget, (name, read))
    timer.daemon = True
    try:
        timer.start()
    except RuntimeError:
        # Not kept with nothing to drop it on time.
        _forget(name, read)


def _forget(name: str, read: float) -> None:
    held = _PROVINCES.get(name)
    # A newer copy is left to its own timer.
    if held is not None and held[1] == read:
        _PROVINCES.pop(name, None)


def _refresh_due(layer: LocalLayer) -> bool:
    """Whether the newest province, in memory or Redis, is near the end of its life, with no build failed lately."""
    if _just_failed(layer):
        return False
    held = _in_memory(layer)
    if held is not None and LIVE_CACHE_SECONDS - (time.time() - held[1]) > LIVE_REFRESH_AHEAD_SECONDS:
        return False
    # Redis may hold a newer copy, from another pod, or the only one, after a restart.
    left = LiveCache.seconds_left(_province_key(layer))
    if left is not None:
        return left <= LIVE_REFRESH_AHEAD_SECONDS
    # Not in Redis, which may be down or refusing it: memory's copy is all there is.
    return held is not None


def _unnested(layer: LocalLayer, areas: list) -> tuple:
    """Return SQL reading `areas` as rows of `shape` and the layer's properties, and its binds."""
    rows = (
        f"unnest(:shape, {', '.join(f':{name}' for name in layer.properties)}) "
        f"AS r (shape, {', '.join(layer.properties)})"
    )
    return rows, {name: [area[name] for area in areas] for name in ('shape', *layer.properties)}


class LocalLayerService:
    """Serves hosted layers from the cache schema, and live ones from the BCGW."""

    @staticmethod
    def layer_for(object_name: str) -> Optional[LocalLayer]:
        """Return the registered layer, or None if unknown or hidden; a restricted one is noted for the audit."""
        if is_hidden(object_name):
            return None
        if is_access_checked(object_name):
            AuditService.note_restricted_layer(object_name)
        return LOCAL_LAYERS.get(object_name)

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
        """Build a tile from the BCGW, or take it from the cache."""
        if z < LIVE_MIN_ZOOM or not _is_near_bc(z, x, y):
            return b''

        key = f'tile/{layer.mvt_layer}/{z}/{x}/{y}'
        tile = LiveCache.get(key)
        if tile is None:
            tile, read = cls._read_live_tile(layer, z, x, y)
            # Counted from the read, so nothing is held past BCGW's limit.
            LiveCache.put(key, tile, read)
        if z < LIVE_FULL_DETAIL_ZOOM:
            # On hits too: a view that stays put asks for no new tiles.
            cls._refresh_ahead(layer)
        return tile

    @classmethod
    def _read_live_tile(cls, layer: LocalLayer, z: int, x: int, y: int) -> tuple:
        """Return a tile and when its areas were read: cut from the simplified province when zoomed out."""
        if z < LIVE_FULL_DETAIL_ZOOM:
            areas, read = cls._province_in_tile(layer, z, x, y)
            return cls._encode_areas(layer, areas, HOSTED_SRID, (z, x, y)), read

        # Held through the encode too, as the areas stay in memory until then.
        if not _READING.acquire(timeout=LIVE_TILE_WAIT_SECONDS):  # pylint: disable=consider-using-with
            current_app.logger.warning('A %s tile waited %ss for a BCGW read.', layer.mvt_layer, LIVE_TILE_WAIT_SECONDS)
            raise ServiceUnavailableError(BUSY_MESSAGE)
        try:
            read = time.time()
            return cls._encode_areas(layer, cls._areas_in_tile(layer, z, x, y), BCGW_SRID, (z, x, y)), read
        finally:
            _READING.release()

    @classmethod
    def _encode_areas(cls, layer: LocalLayer, areas: list, srid: int, address: tuple) -> bytes:
        """Encode areas as one tile; empty when there are none."""
        if not areas:
            return b''
        rows, binds = _unnested(layer, areas)
        source = f"""(
            SELECT ST_Transform(ST_GeomFromWKB(shape, {srid}), {HOSTED_SRID}) AS geom, {', '.join(layer.properties)}
            FROM {rows}
        )"""
        z, x, y = address
        return cls._encode(layer, source, 'a.geom', {'z': z, 'x': x, 'y': y, **binds})

    @staticmethod
    def _areas_in_tile(layer: LocalLayer, z: int, x: int, y: int) -> list:
        """Return the areas the BCGW has in a tile."""
        # Segmentized because a straight tile edge is a curve in Albers.
        box = db.session.execute(
            text(f"""
                SELECT ST_XMin(env) AS xmin, ST_YMin(env) AS ymin, ST_XMax(env) AS xmax, ST_YMax(env) AS ymax
                FROM (
                    SELECT ST_Transform(ST_Segmentize(tile, ST_Perimeter(tile) / 32), {BCGW_SRID}) AS env
                    FROM ST_TileEnvelope(:z, :x, :y, margin => :margin) AS tile
                ) AS projected
            """),
            {'z': z, 'x': x, 'y': y, 'margin': MVT_BUFFER / MVT_EXTENT},
        ).mappings().one()
        return layer.live_reader.areas_in_box(**box)

    @classmethod
    def _province_in_tile(cls, layer: LocalLayer, z: int, x: int, y: int) -> tuple:
        """Return the simplified areas a tile meets, not the whole province, and when they were read."""
        province, read = cls._province(layer)
        west, south, east, north = _tile_box(z, x, y)
        return [
            area for area in province
            if area['xmin'] <= east and area['xmax'] >= west and area['ymin'] <= north and area['ymax'] >= south
        ], read

    @classmethod
    def _province(cls, layer: LocalLayer) -> tuple:
        """Return every area simplified, in web mercator with its box, and when: one BCGW read per cache life."""
        held = _in_memory(layer) or _from_redis(layer)
        if held is not None:
            return held

        lock = _BUILDING[layer.mvt_layer]
        if not lock.acquire(timeout=LIVE_BUILD_WAIT_SECONDS):  # pylint: disable=consider-using-with
            # The build waited on may have just finished.
            held = _in_memory(layer) or _from_redis(layer)
            if held is None:
                raise ServiceUnavailableError(UNCACHED_MESSAGE)
            return held
        try:
            # Built, or failed, by another thread while this one waited.
            held = _in_memory(layer) or _from_redis(layer)
            if held is None:
                # Rather than each waiting tile trying an unreachable BCGW again in turn.
                if _just_failed(layer):
                    raise ServiceUnavailableError(UNCACHED_MESSAGE)
                held = cls._build_province(layer)
        finally:
            lock.release()
        return held

    @classmethod
    def _build_province(cls, layer: LocalLayer) -> tuple:
        """Read and simplify the province a batch at a time, so its full detail is never all in memory."""
        read = time.time()
        areas = []
        try:
            with closing(layer.live_reader.area_batches(LIVE_BATCH_AREAS)) as batches:
                for batch in batches:
                    areas.extend(cls._simplify(layer, batch))
        except Exception:  # noqa: B902
            _BUILD_FAILED[layer.mvt_layer] = time.monotonic()
            raise
        _hold(layer, (areas, read))
        # For other pods and after a restart; this one serves from memory even if Redis will not hold it.
        LiveCache.put_rows(_province_key(layer), areas, read)
        return areas, read

    @classmethod
    def _refresh_ahead(cls, layer: LocalLayer) -> None:
        """Rebuild the province in the background before it expires, so a view in use never waits for it."""
        lock = _BUILDING[layer.mvt_layer]
        # A build already running is enough.
        if lock.locked() or not _refresh_due(layer):
            return
        app = current_app._get_current_object()  # pylint: disable=protected-access

        def warn(exc: Exception) -> None:
            # Tiles keep the old copy, and a later zoomed-out tile tries again.
            app.logger.warning('Could not refresh the simplified %s: %s', layer.mvt_layer, type(exc).__name__)

        def refresh() -> None:
            # Another tile's thread may have started first.
            if not lock.acquire(blocking=False):  # pylint: disable=consider-using-with
                return
            try:
                with app.app_context():
                    # Or finished first.
                    if _refresh_due(layer):
                        cls._build_province(layer)
            except Exception as exc:  # noqa: B902 # pylint: disable=broad-except
                warn(exc)
            finally:
                lock.release()

        try:
            threading.Thread(target=refresh, daemon=True).start()
        except RuntimeError as exc:
            warn(exc)

    @staticmethod
    def _simplify(layer: LocalLayer, areas: list) -> list:
        """Simplify BC Albers shapes about as the hosted copy was, as web mercator WKB with their boxes."""
        columns = ', '.join(layer.properties)
        rows, binds = _unnested(layer, areas)
        simplified = db.session.execute(
            text(f"""
                SELECT ST_AsBinary(geom) AS shape, ST_XMin(geom) AS xmin, ST_YMin(geom) AS ymin,
                       ST_XMax(geom) AS xmax, ST_YMax(geom) AS ymax, {columns}
                FROM (
                    -- Not topology-preserving: on PIP it took a third of the time, and
                    -- MakeValid mends any crossing it leaves.
                    SELECT ST_Multi(ST_CollectionExtract(ST_MakeValid(ST_Transform(
                               ST_Simplify(ST_GeomFromWKB(shape, {BCGW_SRID}), :tolerance, true),
                               {HOSTED_SRID})), 3)) AS geom,
                           {columns}
                    FROM {rows}
                    -- Not inlined, which would simplify once per box column.
                    OFFSET 0
                ) AS simplified
                -- A shapeless area is null here, and dropped too.
                WHERE NOT ST_IsEmpty(geom)
            """),
            {'tolerance': LIVE_PROVINCE_SIMPLIFY_METRES, **binds},
        ).mappings().all()
        return [{**row, 'shape': bytes(row['shape'])} for row in simplified]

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

    @staticmethod
    def feature(layer: LocalLayer, feature_key: str) -> Optional[dict]:
        """Return one feature's full record, contacts and all, or None.

        The tile carries only the style's fields plus this key, so this is how
        the panel gets from a boundary to the nation's contacts. Only the shape
        is sent to Postgres, to be measured.
        """
        record = layer.live_reader.record(feature_key) if layer.live_reader else None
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

    @staticmethod
    def intersecting(layer: LocalLayer, selection, limit: int) -> tuple:
        """Return (features, matched) of a live layer touching the selected features."""
        if not layer.live_reader:
            return [], 0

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
        layer = LOCAL_LAYERS.get(object_name)
        if layer and layer.live_reader:
            return layer.live_reader.last_updated()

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
        layer = LOCAL_LAYERS.get(object_name)
        if layer and layer.live_reader:
            # Its tiles are empty below this, whatever the style says.
            min_zoom = max(min_zoom or 0, LIVE_MIN_ZOOM)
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
