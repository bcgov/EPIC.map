"""Tests for hosted layers read from the BCGW: stubbed Oracle rows, real PostGIS."""
import time
from datetime import datetime
from http import HTTPStatus
from unittest.mock import patch

import pytest
from sqlalchemy import text

from map_api.exceptions import ServiceUnavailableError
from map_api.models.db import db
from map_api.schemas.local_layer import LocalLayerFeatureSchema
from map_api.services.local_layer_service import (
    LOCAL_LAYERS, MVT_BUFFER, MVT_EXTENT, PIP_OBJECT_NAME, LocalLayerService, _is_near_bc)
from map_api.services.local_layer_service.live import PipReader
from map_api.services.local_layer_service.live_cache import LiveCache
from map_api.services.selection import Selection
from map_api.utils.constant import LIVE_CACHE_SECONDS
from tests.utilities.factory_utils import factory_auth_header, factory_user, restrict_layers
from tests.utilities.fake_redis import FakeRedis


GUID = '44AD0BF7899D42CDBFC9597FA963A1CE'
ROWS = 'map_api.services.local_layer_service.live.ProxyService.rows'
ENDPOINT = f'/api/local/layers/{PIP_OBJECT_NAME}'

# The z9 tile over -123, 49, and a square inside it.
TILE = (9, 81, 175)
# The tiles holding that square below zoom 9.
LOW_TILES = ((6, 10, 21), (7, 20, 43), (8, 40, 87))
A_SQUARE = 'POLYGON((-123 49, -123 49.1, -122.9 49.1, -122.9 49, -123 49))'

PRIVATE_COLUMNS = (
    'contact_email_address', 'contact_fax_number', 'contact_title', 'public_contact_comment',
    'private_contact_comment', 'contact_metadata', 'contact_additional_information',
)


def live_pip():
    """Return the layer as layer_for gives it."""
    return LOCAL_LAYERS[PIP_OBJECT_NAME]


def albers_wkb(wkt=A_SQUARE):
    """Return a shape as Oracle would send it."""
    return bytes(db.session.execute(
        text('SELECT ST_AsBinary(ST_Transform(ST_GeomFromText(:wkt, 4326), 3005))'), {'wkt': wkt}
    ).scalar())


def an_area(wkt=A_SQUARE):
    """Return one area as Oracle's tile queries send it."""
    return {'cnsltn_area_guid': GUID, 'cnsltn_area_name': 'Taku River Tlingit First Nation',
            'contact_count': 2, 'shape': albers_wkb(wkt)}


def contact_row(**overrides):
    """Return one row of the table: an area, repeated for one of its contacts."""
    return {
        **{column: None for column in (*PipReader.AREA_COLUMNS, *PipReader.CONTACT_COLUMNS.values())},
        'cnsltn_area_guid': GUID,
        'cnsltn_area_name': 'Taku River Tlingit First Nation',
        'cnsltn_area_update_date': datetime(2026, 9, 29),
        **overrides,
    }


@pytest.mark.parametrize('sql', [
    PipReader.AREAS_IN_BOX, PipReader.ALL_AREAS, PipReader.CONTACTS, PipReader.SHAPE, PipReader.TOUCHING,
    PipReader.LAST_UPDATED,
])
def test_no_query_asks_for_a_private_column(sql):
    """Named columns only, so nothing arrives that is not shown."""
    assert '*' not in sql.replace('count(*)', '')
    assert not [column for column in PRIVATE_COLUMNS if column in sql]


def test_an_area_s_rows_fold_into_one_record_of_contacts():
    """One area, one entry per contact, in the shape the ingest stores."""
    contacts = [
        contact_row(contact_guid='C1', contact_organization_name='Band office'),
        contact_row(contact_guid='C2', contact_organization_name='Lands office'),
    ]
    with patch(ROWS, side_effect=[contacts, [{'shape': b'wkb'}]]):
        record = PipReader.record(GUID)

    assert record['contact_count'] == 2
    assert [contact['contactGuid'] for contact in record['contacts']] == ['C1', 'C2']
    assert record['shape'] == b'wkb'


def test_an_unknown_area_is_none():
    """And its shape is not asked for."""
    with patch(ROWS, return_value=[]) as rows:
        assert PipReader.record(GUID) is None

    rows.assert_called_once()


def test_pip_is_read_live():
    """There is no copy here to fall back on."""
    assert live_pip().live_reader is PipReader
    assert live_pip().table is None


@pytest.mark.parametrize('tile, near', [
    (TILE, True),
    ((9, 60, 150), True),       # Haida Gwaii side
    ((9, 256, 170), False),     # London
    ((9, 81, 330), False),      # south Pacific
])
def test_only_tiles_near_bc_are_worth_asking_for(tile, near):
    """The grid covers the world; the warehouse covers BC."""
    assert _is_near_bc(*tile) is near


def test_a_live_tile_holds_the_areas_oracle_returned(app, session):
    """Projected, encoded, and carrying what the style matches on."""
    with patch(ROWS, return_value=[an_area()]) as rows:
        tile = LocalLayerService.tile(live_pip(), *TILE)

    assert b'Taku River Tlingit First Nation' in tile
    assert GUID.encode() in tile
    box = rows.call_args.kwargs
    bare = db.session.execute(text(
        'SELECT ST_XMax(e) - ST_XMin(e) FROM ST_Transform(ST_Segmentize(ST_TileEnvelope(9, 81, 175), 100), 3005) AS e'
    )).scalar()
    # The tile plus its buffer each side, so areas just past a seam are drawn.
    assert box['xmax'] - box['xmin'] == pytest.approx(bare * (1 + 2 * MVT_BUFFER / MVT_EXTENT), rel=0.002)


@pytest.mark.parametrize('tile', [(9, 256, 170), (6, 32, 21)])
def test_a_live_tile_away_from_bc_is_empty_unasked(app, session, tile, live_cache):
    """London, at both depths; nor is it worth holding."""
    with patch(ROWS) as rows:
        assert LocalLayerService.tile(live_pip(), *tile) == b''

    rows.assert_not_called()
    assert live_cache.values == {}


def test_a_live_tile_is_read_once_per_cache_life(app, session, live_cache):
    """BCGW agreed to Redis holding one for ten minutes at most."""
    with patch(ROWS, return_value=[an_area()]) as rows:
        first = LocalLayerService.tile(live_pip(), *TILE)
        second = LocalLayerService.tile(live_pip(), *TILE)

    assert second == first
    rows.assert_called_once()
    # Counted from the read, so a little under.
    expiry, = live_cache.expiries.values()
    assert LIVE_CACHE_SECONDS - 2 <= expiry <= LIVE_CACHE_SECONDS <= 10 * 60


def test_an_empty_live_tile_is_held_too(app, session):
    """Asking again would find nothing again."""
    with patch(ROWS, return_value=[]) as rows:
        assert LocalLayerService.tile(live_pip(), *TILE) == b''
        assert LocalLayerService.tile(live_pip(), *TILE) == b''

    rows.assert_called_once()


def test_low_zooms_are_cut_from_one_read_of_the_province(app, session):
    """The whole province once, not once per tile."""
    with patch(ROWS, return_value=[an_area()]) as rows:
        tiles = [LocalLayerService.tile(live_pip(), *tile) for tile in LOW_TILES]

    assert all(b'Taku River Tlingit First Nation' in tile for tile in tiles)
    rows.assert_called_once()
    assert rows.call_args.args[0] == PipReader.ALL_AREAS


def test_the_province_is_held_simplified(app, session):
    """As the hosted copy was, so a z6 tile does not read every vertex; and no contacts."""
    circle = db.session.execute(
        text("SELECT ST_AsText(ST_Buffer(ST_Point(-123, 49), 0.1, 'quad_segs=256'))")
    ).scalar()
    with patch(ROWS, return_value=[an_area(circle)]):
        LocalLayerService.tile(live_pip(), *LOW_TILES[0])

    (held,), _ = LiveCache.get_rows('generalized/pip_consultation_areas')
    points, west = db.session.execute(
        text('SELECT ST_NPoints(g), ST_XMin(g) FROM ST_GeomFromWKB(:shape) AS g'), {'shape': held['shape']}
    ).one()
    assert points < 1025 / 4
    # Web mercator metres for -123.1.
    assert west == pytest.approx(-13_703_500, rel=1e-3)
    assert set(held) == {'shape', *live_pip().properties}


def test_an_area_without_a_shape_does_not_stop_the_province(app, session):
    """The warehouse is not checked the way a delivered extract was."""
    shapeless = {**an_area(), 'cnsltn_area_guid': 'NO_SHAPE', 'shape': None}

    with patch(ROWS, return_value=[an_area(), shapeless]):
        tile = LocalLayerService.tile(live_pip(), *LOW_TILES[0])

    assert b'Taku River Tlingit First Nation' in tile
    (held,), _ = LiveCache.get_rows('generalized/pip_consultation_areas')
    assert held['cnsltn_area_guid'] == GUID


def test_a_low_tile_lives_no_longer_than_the_province_it_was_cut_from(app, session, live_cache):
    """Nine minutes into the province's ten, its tiles get one."""
    with patch(ROWS, return_value=[an_area()]):
        LocalLayerService.tile(live_pip(), *LOW_TILES[0])
    rows, read = LiveCache.get_rows('generalized/pip_consultation_areas')
    LiveCache.put_rows('generalized/pip_consultation_areas', rows, read - 9 * 60)

    LocalLayerService.tile(live_pip(), *LOW_TILES[1])

    assert live_cache.expiries['live:tile/pip_consultation_areas/7/20/43'] == pytest.approx(60, abs=2)


def test_a_province_read_ten_minutes_ago_is_not_held(app, session, live_cache):
    """Nothing is held past BCGW's limit, even for a second."""
    LiveCache.put_rows('generalized/pip_consultation_areas', [], time.time() - LIVE_CACHE_SECONDS)

    assert live_cache.values == {}


def test_without_redis_a_tile_is_read_live(app, session, monkeypatch):
    """A cache that is down costs speed, not the map."""
    monkeypatch.setattr(LiveCache, '_client', FakeRedis(down=True))

    with patch(ROWS, return_value=[an_area()]):
        assert b'Taku River Tlingit First Nation' in LocalLayerService.tile(live_pip(), *TILE)


def test_without_redis_low_zooms_are_unavailable_unasked(app, session, monkeypatch):
    """Else every zoomed-out tile would read the whole province again."""
    monkeypatch.setattr(LiveCache, '_client', FakeRedis(down=True))

    with patch(ROWS) as rows, pytest.raises(ServiceUnavailableError):
        LocalLayerService.tile(live_pip(), *LOW_TILES[0])

    rows.assert_not_called()


def test_a_live_tile_is_not_stored_by_the_browser(app, client, jwt, session):
    """Redis holds it as long as BCGW allows, so the browser may add nothing."""
    with patch(ROWS, return_value=[an_area()]):
        response = client.get(f'{ENDPOINT}/tiles/9/81/175', headers=factory_auth_header(jwt))

    assert response.status_code == HTTPStatus.OK
    assert 'no-store' in response.headers['Cache-Control']


def test_a_live_record_is_measured_and_fits_the_schema(app, session, live_cache):
    """Area, perimeter and bounds are ours; the shape itself is not served."""
    with patch(ROWS, side_effect=[[contact_row(contact_guid='C1')], [{'shape': albers_wkb()}]]):
        feature = LocalLayerService.feature(live_pip(), GUID)

    served = LocalLayerFeatureSchema().dump(feature)
    assert 'shape' not in feature
    # PostGIS itself moves a point about half a metre going to Albers and back.
    assert served['bounds'] == pytest.approx([-123, 49, -122.9, 49.1], abs=1e-4)
    assert served['areaSquareMetres'] == pytest.approx(81_300_000, rel=0.01)
    assert served['updatedDate'] == '2026-09-29'
    assert served['contactCount'] == 1
    # Contacts are never held.
    assert live_cache.values == {}


def insert_footprint(feature_id, wkt):
    """Store one EAO footprint to select."""
    db.session.execute(
        text("""
            INSERT INTO cache.eao_project_data (
                feature_id, source_layer, style_category, is_amendment, is_footprint,
                track_id, project_name, label, geom
            ) VALUES (
                :feature_id, 'polygon', 'footprint', false, true, 205, 'A project', 'A label',
                ST_Transform(ST_GeomFromText(:wkt, 4326), 3857)
            )
        """),
        {'feature_id': feature_id, 'wkt': wkt},
    )


def test_a_live_search_sends_one_outline_and_caps_the_list(app, session, live_cache):
    """Overlapping footprints are merged: Oracle refuses a shape that overlaps itself."""
    insert_footprint('{F1}', A_SQUARE)
    insert_footprint('{F2}', A_SQUARE)
    found = [{'id': str(number), 'name': f'Nation {number}'} for number in range(3)]

    with patch(ROWS, return_value=found) as rows:
        features, matched = LocalLayerService.intersecting(
            live_pip(), Selection(eao=['{F1}', '{F2}'], imported=[], user_id=0), 2
        )

    assert (len(features), matched) == (2, 3)
    assert features[0] == {'id': '0', 'name': 'Nation 0', 'properties': []}
    sent = rows.call_args.kwargs
    assert sent['outline'].startswith('POLYGON((')
    # Oracle wants counterclockwise rings, and an outline longer than a string as a CLOB.
    assert db.session.execute(text('SELECT ST_IsPolygonCCW(ST_GeomFromText(:wkt))'), {'wkt': sent['outline']}).scalar()
    assert sent['clobs'] == ('outline',)
    assert live_cache.values == {}


def test_a_live_search_of_nothing_is_not_sent(app, session):
    """No such footprint, so nothing to ask with."""
    with patch(ROWS) as rows:
        assert LocalLayerService.intersecting(
            live_pip(), Selection(eao=['{GONE}'], imported=[], user_id=0), 2
        ) == ([], 0)

    rows.assert_not_called()


def test_a_live_layer_is_drawn_from_its_style_s_zoom(app, session):
    """Zoom 6, as the hosted copy was, now that the province is held simplified."""
    db.session.execute(
        text("""
            INSERT INTO cache.local_layer_styles (object_name, source_layer, style, manifest)
            VALUES (:name, 'pip_consultation_areas', '{"source": {"minZoom": 6}, "layers": []}', '{}')
        """),
        {'name': PIP_OBJECT_NAME},
    )

    assert LocalLayerService.style(PIP_OBJECT_NAME)['source']['min_zoom'] == 6


def test_a_live_layer_is_dated_by_the_warehouse(app, client, jwt, session):
    """Not by our load history."""
    with patch(ROWS, return_value=[{'updated': datetime(2026, 11, 30)}]):
        response = client.get(ENDPOINT, headers=factory_auth_header(jwt))

    assert response.json['lastUpdated'].startswith('2026-11-30')


def test_a_live_layer_is_never_asked_for_by_an_unlisted_user(app, client, jwt, session, monkeypatch):
    """BCGW trusts us to check, so the check comes first."""
    restrict_layers(app, monkeypatch)
    endpoints = ('', '/style', '/tiles/9/81/175', f'/features/{GUID}')

    with patch(ROWS) as rows:
        answers = [
            client.get(f'{ENDPOINT}{path}', headers=factory_auth_header(jwt)).status_code for path in endpoints
        ]

    assert answers == [HTTPStatus.NOT_FOUND] * 4
    rows.assert_not_called()


def test_an_unreachable_warehouse_is_unavailable(app, client, jwt, session):
    """A 503, not an empty tile that reads as no areas here."""
    with patch(ROWS, side_effect=ServiceUnavailableError('down')):
        response = client.get(f'{ENDPOINT}/tiles/9/81/175', headers=factory_auth_header(jwt))

    assert response.status_code == HTTPStatus.SERVICE_UNAVAILABLE


LAYER_PATHS = ('', '/style', '/tiles/9/81/175', f'/features/{GUID}')


def answer(sql, **_):
    """Oracle's answer to anything: no areas, and a max() of nothing."""
    return [{'updated': None}] if 'max(' in sql else []


def ask_everywhere(client, headers):
    """Ask for PIP by every route: its own endpoints, What's here and favourites."""
    with patch(ROWS, side_effect=answer) as rows:
        codes = [client.get(f'{ENDPOINT}{path}', headers=headers).status_code for path in LAYER_PATHS]
        here = client.post(
            '/api/whats-here', headers=headers, json={'selection': ['{F1}'], 'hosted': [PIP_OBJECT_NAME]}
        )
        favourites = client.get('/api/users/me/favourites', headers=headers)
    return codes, here, PIP_OBJECT_NAME in favourites.get_data(as_text=True), rows


@pytest.mark.parametrize('claims, refused', [
    (None, HTTPStatus.UNAUTHORIZED),
    ({'exp': 1}, HTTPStatus.UNAUTHORIZED),
    ({'azp': 'some-other-app'}, HTTPStatus.UNAUTHORIZED),
    ({'groups': []}, HTTPStatus.FORBIDDEN),
    ({'groups': ['/COMPLIANCE/VIEWER']}, HTTPStatus.FORBIDDEN),
    ({'groups': ['/TRACK/NO_ROLE']}, HTTPStatus.FORBIDDEN),
])
def test_a_live_layer_keeps_the_app_gate(app, client, jwt, session, claims, refused):
    """No valid token from an allowed app, or no Track role: refused before Oracle is asked."""
    factory_user()
    headers = {} if claims is None else factory_auth_header(jwt, **claims)

    codes, here, listed, rows = ask_everywhere(client, headers)

    assert codes == [refused] * len(LAYER_PATHS)
    assert here.status_code == refused
    assert not listed
    rows.assert_not_called()


def test_a_switched_off_live_layer_is_never_asked_for(app, client, jwt, session, monkeypatch):
    """SHOW_PIP_LAYER off hides it as it hides the copy."""
    monkeypatch.setitem(app.config, 'SHOW_PIP_LAYER', False)
    factory_user()

    codes, here, listed, rows = ask_everywhere(client, factory_auth_header(jwt))

    assert codes == [HTTPStatus.NOT_FOUND] * len(LAYER_PATHS)
    assert here.json['results'][0]['status'] == 'error'
    assert not listed
    rows.assert_not_called()


def test_a_track_user_reads_a_live_layer(app, client, jwt, session):
    """The control for the two above: the same requests do reach Oracle."""
    factory_user()

    codes, here, listed, rows = ask_everywhere(client, factory_auth_header(jwt))

    assert codes[0] == HTTPStatus.OK
    assert here.json['results'][0]['status'] == 'empty'
    assert listed
    assert rows.called
