"""Tests for hosted layers read from the BCGW: stubbed Oracle rows, real PostGIS."""
import time
from datetime import datetime
from http import HTTPStatus
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from sqlalchemy import text

from map_api.exceptions import ServiceUnavailableError
from map_api.models.db import db
from map_api.schemas.local_layer import LocalLayerFeatureSchema
from map_api.services.local_layer_service import (
    LOCAL_LAYERS, MVT_BUFFER, MVT_EXTENT, PIP_OBJECT_NAME, LocalLayerService, _is_near_bc)
from map_api.services.local_layer_service.live import PipReader
import map_api.services.local_layer_service.live_cache as cache_module
from map_api.services.local_layer_service.live_cache import LiveCache
from map_api.services.selection import Selection
from map_api.utils.constant import LIVE_CACHE_SECONDS, LIVE_CACHE_TIMEOUT_SECONDS
from tests.utilities.factory_utils import factory_auth_header, factory_user, restrict_layers
from tests.utilities.fake_redis import FakeRedis


GUID = '44AD0BF7899D42CDBFC9597FA963A1CE'
ROWS = 'map_api.services.local_layer_service.live.ProxyService.rows'
ENDPOINT = f'/api/local/layers/{PIP_OBJECT_NAME}'

# The z9 tile over -123, 49, and a square inside it.
TILE = (9, 81, 175)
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
    PipReader.AREAS_IN_BOX, PipReader.CONTACTS, PipReader.SHAPE, PipReader.TOUCHING, PipReader.LAST_UPDATED,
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


@pytest.mark.parametrize('tile', [(8, 40, 87), (9, 256, 170)])
def test_a_live_tile_too_far_out_or_away_is_empty_unasked(app, session, tile, live_cache):
    """Below zoom 9 there is no simplified copy to draw; nor is either worth holding."""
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


def test_a_slow_read_leaves_the_tile_less_time(app, session, live_cache, monkeypatch):
    """Its ten minutes count from the BCGW read, not from when it is stored."""
    stored = time.time() + 5 * 60
    monkeypatch.setattr(cache_module, 'time', SimpleNamespace(time=lambda: stored))

    with patch(ROWS, return_value=[an_area()]):
        LocalLayerService.tile(live_pip(), *TILE)

    expiry, = live_cache.expiries.values()
    assert expiry == pytest.approx(LIVE_CACHE_SECONDS - 5 * 60, abs=2)


def test_a_tile_is_held_ten_minutes_from_its_read(app, live_cache):
    """Not from when it was stored, so a slow build does not stretch BCGW's limit."""
    with app.app_context():
        LiveCache.put('tile/a', b'nine minutes old', time.time() - 9 * 60)
        LiveCache.put('tile/b', b'ten minutes old', time.time() - LIVE_CACHE_SECONDS)

    assert live_cache.expiries == {'live:tile/a': pytest.approx(60, abs=2)}


def test_the_redis_client_keeps_tiles_as_bytes_and_gives_up_quickly(app, monkeypatch):
    """A decoding client would make every hit a 500; one with no timeout would hang on a stuck Redis."""
    monkeypatch.setattr(LiveCache, '_client', None)

    with app.app_context():
        options = LiveCache._redis().connection_pool.connection_kwargs  # pylint: disable=protected-access

    assert not options.get('decode_responses')
    assert options['socket_timeout'] == options['socket_connect_timeout'] == LIVE_CACHE_TIMEOUT_SECONDS


def test_without_redis_a_tile_is_read_live(app, session, monkeypatch):
    """A cache that is down costs speed, not the map."""
    monkeypatch.setattr(LiveCache, '_client', FakeRedis(down=True))

    with patch(ROWS, return_value=[an_area()]):
        assert b'Taku River Tlingit First Nation' in LocalLayerService.tile(live_pip(), *TILE)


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


def test_a_live_layer_is_floored_at_zoom_nine(app, session):
    """Which is what makes the panel say to zoom in."""
    db.session.execute(
        text("""
            INSERT INTO cache.local_layer_styles (object_name, source_layer, style, manifest)
            VALUES (:name, 'pip_consultation_areas', '{"source": {"minZoom": 6}, "layers": []}', '{}')
        """),
        {'name': PIP_OBJECT_NAME},
    )

    assert LocalLayerService.style(PIP_OBJECT_NAME)['source']['min_zoom'] == 9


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
