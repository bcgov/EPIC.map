"""Tests for hosted layers read from the BCGW: stubbed Oracle rows, real PostGIS."""
import threading
import time
from datetime import datetime
from http import HTTPStatus
from types import SimpleNamespace
from unittest.mock import patch

import pytest
import redis
from sqlalchemy import text

from map_api.exceptions import ServiceUnavailableError
from map_api.models.db import db
from map_api.schemas.local_layer import LocalLayerFeatureSchema
import map_api.services.local_layer_service as service_module
from map_api.services.local_layer_service import (
    LOCAL_LAYERS, MVT_BUFFER, MVT_EXTENT, PIP_OBJECT_NAME, WEB_MERCATOR_HALF, LocalLayerService, _is_near_bc, _tile_box)
from map_api.services.local_layer_service.live import PipReader
import map_api.services.local_layer_service.live_cache as cache_module
from map_api.services.local_layer_service.live_cache import LiveCache
from map_api.services.selection import Selection
from map_api.utils.constant import (
    LIVE_BATCH_AREAS, LIVE_CACHE_SECONDS, LIVE_CACHE_TIMEOUT_SECONDS, LIVE_REFRESH_AHEAD_SECONDS, LIVE_RETRY_SECONDS,
    LIVE_TILE_READS)
from tests.utilities.factory_utils import factory_auth_header, factory_user, non_idir_claims
from tests.utilities.fake_redis import FakeRedis


GUID = '44AD0BF7899D42CDBFC9597FA963A1CE'
ROWS = 'map_api.services.local_layer_service.live.ProxyService.rows'
BATCHES = 'map_api.services.local_layer_service.live.ProxyService.batches'
PROVINCE = 'province/pip_consultation_areas'
ENDPOINT = f'/api/local/layers/{PIP_OBJECT_NAME}'

# The z10 tile over -123, 49, the shallowest read at full detail, and a square inside it.
TILE = (10, 162, 351)
A_SQUARE = 'POLYGON((-123 49, -123 49.1, -122.9 49.1, -122.9 49, -123 49))'
# The tiles holding that square below zoom 10, cut from the simplified province.
LOW_TILES = ((6, 10, 21), (7, 20, 43), (8, 40, 87), (9, 81, 175))
# Near Fort Nelson, in none of those tiles.
FAR_SQUARE = 'POLYGON((-122.7 58.8, -122.7 58.9, -122.6 58.9, -122.6 58.8, -122.7 58.8))'

PRIVATE_COLUMNS = (
    'contact_email_address', 'contact_fax_number', 'contact_title', 'public_contact_comment',
    'private_contact_comment', 'contact_metadata', 'contact_additional_information',
)


class Threads:
    """Stands in for threading in the service: records each refresh rather than starting it."""

    def __init__(self):
        """Start with none."""
        self.started = []
        self.timers = []

    def Thread(self, target, daemon):  # noqa: N802 # pylint: disable=invalid-name
        """Return a thread whose start keeps `target` for the test to run."""
        assert daemon
        return SimpleNamespace(start=lambda: self.started.append(target))

    def Timer(self, interval, function, args):  # noqa: N802 # pylint: disable=invalid-name
        """Return a timer whose start keeps it for the test to fire."""
        timer = SimpleNamespace(interval=interval, fire=lambda: function(*args), daemon=False)
        timer.start = lambda: self.timers.append(timer)
        return timer


@pytest.fixture(autouse=True)
def threads(monkeypatch):
    """Keep refreshes off real threads."""
    fake = Threads()
    monkeypatch.setattr(service_module, 'threading', fake)
    return fake


@pytest.fixture(autouse=True)
def no_failed_build(monkeypatch):
    """Start each test with no recent failure for tiles to fail fast on."""
    monkeypatch.setattr(service_module, '_BUILD_FAILED', {})


@pytest.fixture(autouse=True)
def provinces(monkeypatch):
    """Start each test with no province in memory, and give the test what is held there."""
    held = {}
    monkeypatch.setattr(service_module, '_PROVINCES', held)
    return held


@pytest.fixture()
def build_lock():
    """Give the test the lock on building PIP's province, and free it after if still held."""
    lock = service_module._BUILDING['pip_consultation_areas']  # pylint: disable=protected-access
    yield lock
    if lock.locked():
        lock.release()


@pytest.fixture()
def read_slots():
    """Take every full-detail read slot, as a burst of tiles would, and give them back after."""
    reading = service_module._READING  # pylint: disable=protected-access
    taken = [reading.acquire(blocking=False) for _ in range(LIVE_TILE_READS)]
    assert all(taken)
    yield
    for _ in taken:
        reading.release()


def free_read_slots():
    """Return how many full-detail read slots are free, leaving them so."""
    reading = service_module._READING  # pylint: disable=protected-access
    taken = [reading.acquire(blocking=False) for _ in range(LIVE_TILE_READS)]
    for got in taken:
        if got:
            reading.release()
    return sum(taken)


@pytest.fixture()
def clock(monkeypatch):
    """Stop the service's and the cache's clocks; a test moves them on through `clock.now`."""
    stopped = SimpleNamespace(now=time.time())
    reading = SimpleNamespace(time=lambda: stopped.now, monotonic=lambda: stopped.now)
    monkeypatch.setattr(service_module, 'time', reading)
    monkeypatch.setattr(cache_module, 'time', reading)
    return stopped


def province_of(*batches):
    """Patch the province read to give these batches of areas each time it is made, as a generator."""
    return patch(BATCHES, side_effect=lambda *args, **kwargs: (batch for batch in batches))


def ageing_province(live_cache, seconds_left):
    """Build the province through a zoomed-out tile, leave it `seconds_left` to live, and return that tile."""
    with province_of([an_area()]):
        tile = LocalLayerService.tile(live_pip(), *LOW_TILES[0])
    live_cache.expiries['live:' + PROVINCE] = seconds_left
    areas, _ = service_module._PROVINCES['pip_consultation_areas']  # pylint: disable=protected-access
    service_module._PROVINCES['pip_consultation_areas'] = (  # pylint: disable=protected-access
        areas, time.time() - (LIVE_CACHE_SECONDS - seconds_left))
    return tile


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
        'SELECT ST_XMax(e) - ST_XMin(e) FROM ST_Transform(ST_Segmentize(ST_TileEnvelope(10, 162, 351), 100), 3005) AS e'
    )).scalar()
    # The tile plus its buffer each side, so areas just past a seam are drawn.
    assert box['xmax'] - box['xmin'] == pytest.approx(bare * (1 + 2 * MVT_BUFFER / MVT_EXTENT), rel=0.002)


@pytest.mark.parametrize('tile', [(5, 5, 10), (6, 32, 21), (9, 256, 170)])
def test_a_live_tile_too_far_out_or_away_is_empty_unasked(app, session, tile, live_cache):
    """Zoom 5 is past the style's floor, and London is not BC; nor is either worth holding."""
    with patch(ROWS) as rows, patch(BATCHES) as batches:
        assert LocalLayerService.tile(live_pip(), *tile) == b''

    rows.assert_not_called()
    batches.assert_not_called()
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
    """The whole province once, not once per tile, a batch at a time."""
    with province_of([an_area()]) as batches:
        tiles = [LocalLayerService.tile(live_pip(), *tile) for tile in LOW_TILES]

    assert all(b'Taku River Tlingit First Nation' in tile for tile in tiles)
    batches.assert_called_once_with(PipReader.ALL_AREAS, LIVE_BATCH_AREAS)


def test_the_province_is_held_simplified(app, session):
    """As the hosted copy was, so a z6 tile does not read every vertex; and no contacts."""
    circle = db.session.execute(
        text("SELECT ST_AsText(ST_Buffer(ST_Point(-123, 49), 0.1, 'quad_segs=256'))")
    ).scalar()
    with province_of([an_area(circle)]):
        LocalLayerService.tile(live_pip(), *LOW_TILES[0])

    (held,), _ = LiveCache.get_rows(PROVINCE)
    points, west = db.session.execute(
        text('SELECT ST_NPoints(g), ST_XMin(g) FROM ST_GeomFromWKB(:shape) AS g'), {'shape': held['shape']}
    ).one()
    assert points < 1025 / 4
    # Web mercator metres for -123.1, and its box beside it.
    assert west == pytest.approx(-13_703_500, rel=1e-3)
    assert held['xmin'] == pytest.approx(west)
    assert set(held) == {'shape', 'xmin', 'ymin', 'xmax', 'ymax', *live_pip().properties}


def test_each_batch_is_simplified_before_the_next_is_read(app, session):
    """So the province's full detail is never all in memory."""
    north = {**an_area('POLYGON((-123 49.2, -123 49.3, -122.9 49.3, -122.9 49.2, -123 49.2))'),
             'cnsltn_area_guid': 'NORTH'}
    with province_of([an_area()], [north]), patch.object(
            LocalLayerService, '_simplify', wraps=LocalLayerService._simplify) as simplify:
        LocalLayerService.tile(live_pip(), *LOW_TILES[0])

    assert simplify.call_count == 2
    rows, _ = LiveCache.get_rows(PROVINCE)
    assert sorted(row['cnsltn_area_guid'] for row in rows) == sorted([GUID, 'NORTH'])


def test_an_area_without_a_shape_is_left_out_of_the_province(app, session):
    """The warehouse is not checked the way a delivered extract was."""
    shapeless = {**an_area(), 'cnsltn_area_guid': 'NO_SHAPE', 'shape': None}

    with province_of([an_area(), shapeless]):
        tile = LocalLayerService.tile(live_pip(), *LOW_TILES[0])

    assert b'Taku River Tlingit First Nation' in tile
    (held,), _ = LiveCache.get_rows(PROVINCE)
    assert held['cnsltn_area_guid'] == GUID


def test_a_failed_province_read_is_unavailable_and_holds_nothing(app, session, live_cache, build_lock):
    """Part of the province would draw as if the rest had no areas."""
    def failing(*args, **kwargs):
        yield [an_area()]
        raise ServiceUnavailableError('The BC Geographic Warehouse did not answer.')

    with patch(BATCHES, side_effect=failing), pytest.raises(ServiceUnavailableError):
        LocalLayerService.tile(live_pip(), *LOW_TILES[0])

    assert live_cache.values == {}
    assert not build_lock.locked()


def test_a_province_built_while_waiting_is_not_built_again(app, session, provinces):
    """Six cold tiles at once make one read, not six."""
    with province_of([an_area()]):
        LocalLayerService.tile(live_pip(), *LOW_TILES[0])
    held = LiveCache.get_rows(PROVINCE)
    provinces.clear()

    with patch.object(LiveCache, 'get_rows', side_effect=[None, held]), province_of([an_area()]) as batches:
        assert b'Taku River Tlingit First Nation' in LocalLayerService.tile(live_pip(), *LOW_TILES[1])

    batches.assert_not_called()


def test_after_a_failed_build_tiles_answer_503_unasked_until_the_retry(app, session, clock):
    """Rather than each wait out an unreachable BCGW behind the one before."""
    with patch(BATCHES, side_effect=ServiceUnavailableError('down')) as batches:
        for tile in LOW_TILES:
            with pytest.raises(ServiceUnavailableError):
                LocalLayerService.tile(live_pip(), *tile)
    batches.assert_called_once()

    clock.now += LIVE_RETRY_SECONDS
    with province_of([an_area()]) as batches:
        assert b'Taku River Tlingit First Nation' in LocalLayerService.tile(live_pip(), *LOW_TILES[0])
    batches.assert_called_once()


def test_a_tile_that_waited_on_a_failed_build_does_not_try_again(app, session, monkeypatch):
    """The failure is shared with every tile queued behind it."""
    class FailedWhileWaiting:
        """A lock acquired just after another thread's build failed."""

        def acquire(self, timeout):
            """Record the other thread's failure, and give the lock."""
            failed = service_module._BUILD_FAILED  # pylint: disable=protected-access
            failed['pip_consultation_areas'] = time.monotonic()
            return bool(timeout)

        def release(self):
            """Nothing to give back."""

    monkeypatch.setitem(service_module._BUILDING, 'pip_consultation_areas',  # pylint: disable=protected-access
                        FailedWhileWaiting())

    with patch(BATCHES) as batches, pytest.raises(ServiceUnavailableError):
        LocalLayerService.tile(live_pip(), *LOW_TILES[0])

    batches.assert_not_called()


def test_a_tile_waits_on_another_s_build_only_so_long(app, session, monkeypatch, build_lock):
    """A cap per tile on a BCGW that is slow."""
    monkeypatch.setattr(service_module, 'LIVE_BUILD_WAIT_SECONDS', 0.05)
    build_lock.acquire()
    started = time.monotonic()

    with patch(BATCHES) as batches, pytest.raises(ServiceUnavailableError):
        LocalLayerService.tile(live_pip(), *LOW_TILES[0])

    assert time.monotonic() - started < 1
    batches.assert_not_called()


def test_a_tile_that_gives_up_waiting_takes_a_province_that_just_landed(
        app, session, monkeypatch, build_lock, provinces):
    """Rather than answer 503 with a copy now held."""
    monkeypatch.setattr(service_module, 'LIVE_BUILD_WAIT_SECONDS', 0.05)
    with province_of([an_area()]):
        LocalLayerService.tile(live_pip(), *LOW_TILES[0])
    held = LiveCache.get_rows(PROVINCE)
    provinces.clear()
    build_lock.acquire()

    with patch.object(LiveCache, 'get_rows', side_effect=[None, held]), patch(BATCHES) as batches:
        assert b'Taku River Tlingit First Nation' in LocalLayerService.tile(live_pip(), *LOW_TILES[1])

    batches.assert_not_called()


@pytest.mark.parametrize('waited_out', [False, True], ids=['lock taken', 'wait given up'])
def test_a_province_another_thread_built_is_taken_from_memory(
        app, session, live_cache, provinces, monkeypatch, waited_out):
    """Redis need not have it: this pod's build may be the only copy."""
    class LandedWhileWaiting:
        """A lock whose wait ends with another thread's build held."""

        def acquire(self, timeout):
            """Hold the other thread's province, and give the lock unless the wait ran out."""
            provinces['pip_consultation_areas'] = held
            return bool(timeout) and not waited_out

        def release(self):
            """Nothing to give back."""

        def locked(self):
            """Free again, the other build done."""
            return False

    with province_of([an_area()]):
        LocalLayerService.tile(live_pip(), *LOW_TILES[0])
    held = provinces.pop('pip_consultation_areas')
    live_cache.values.clear()
    monkeypatch.setitem(service_module._BUILDING, 'pip_consultation_areas',  # pylint: disable=protected-access
                        LandedWhileWaiting())

    with province_of([an_area()]) as batches:
        assert b'Taku River Tlingit First Nation' in LocalLayerService.tile(live_pip(), *LOW_TILES[1])

    batches.assert_not_called()


def test_with_every_read_slot_busy_a_full_detail_tile_answers_503_unasked(
        app, session, monkeypatch, read_slots, caplog):
    """After a cap on the wait, rather than queue on BCGW with every thread."""
    # Alembic's fileConfig disables existing loggers once a test has run migrations.
    monkeypatch.setattr(app.logger, 'disabled', False)
    monkeypatch.setattr(service_module, 'LIVE_TILE_WAIT_SECONDS', 0.05)
    started = time.monotonic()

    with patch(ROWS) as rows, pytest.raises(ServiceUnavailableError):
        LocalLayerService.tile(live_pip(), *TILE)

    assert time.monotonic() - started < 1
    rows.assert_not_called()
    assert 'A pip_consultation_areas tile waited 0.05s for a BCGW read.' in caplog.text


def test_busy_read_slots_hold_up_neither_a_zoomed_out_tile_nor_a_held_one(
        app, session, monkeypatch, read_slots, live_cache):
    """The cap is on full-detail reads alone."""
    monkeypatch.setattr(service_module, 'LIVE_TILE_WAIT_SECONDS', 0.05)
    LiveCache.put('tile/pip_consultation_areas/10/162/351', b'held', time.time())

    with province_of([an_area()]):
        assert b'Taku River Tlingit First Nation' in LocalLayerService.tile(live_pip(), *LOW_TILES[0])
    with patch(ROWS) as rows:
        assert LocalLayerService.tile(live_pip(), *TILE) == b'held'

    rows.assert_not_called()


def test_a_read_slot_is_given_back_after_a_tile_even_one_that_failed(app, session):
    """Or each failure would take one for good."""
    with patch(ROWS, return_value=[an_area()]):
        LocalLayerService.tile(live_pip(), *TILE)
    with patch(ROWS, side_effect=ServiceUnavailableError('down')), pytest.raises(ServiceUnavailableError):
        LocalLayerService.tile(live_pip(), 10, 163, 351)

    assert free_read_slots() == LIVE_TILE_READS


def test_only_so_many_full_detail_tiles_are_built_at_once(monkeypatch):
    """From the read to the encode, so a burst never holds every tile's areas at once."""
    guard, running, peak = threading.Lock(), [0], [0]

    def areas_in_tile(*_):
        with guard:
            running[0] += 1
            peak[0] = max(peak[0], running[0])
        time.sleep(0.02)
        return ['an area']

    def encode_areas(*_):
        time.sleep(0.02)
        with guard:
            running[0] -= 1
        return b''

    monkeypatch.setattr(LocalLayerService, '_areas_in_tile', staticmethod(areas_in_tile))
    monkeypatch.setattr(LocalLayerService, '_encode_areas', staticmethod(encode_areas))
    burst = [
        threading.Thread(target=LocalLayerService._read_live_tile,  # pylint: disable=protected-access
                         args=(live_pip(), *TILE))
        for _ in range(6)
    ]
    for thread in burst:
        thread.start()
    for thread in burst:
        thread.join()

    assert peak[0] == LIVE_TILE_READS


def test_a_second_low_tile_takes_the_province_from_memory(app, session):
    """Not the whole of it from Redis again, decoded for each tile."""
    with province_of([an_area()]) as batches:
        LocalLayerService.tile(live_pip(), *LOW_TILES[0])
        with patch.object(LiveCache, 'get_rows') as get_rows:
            assert b'Taku River Tlingit First Nation' in LocalLayerService.tile(live_pip(), *LOW_TILES[1])

    get_rows.assert_not_called()
    batches.assert_called_once()


def test_a_pod_with_none_in_memory_keeps_redis_s_copy_and_its_read(app, session, live_cache, provinces):
    """As one just started would: the copy keeps its age, and the next tile does not ask Redis again."""
    with province_of([an_area()]):
        LocalLayerService.tile(live_pip(), *LOW_TILES[0])
    rows, read = LiveCache.get_rows(PROVINCE)
    LiveCache.put_rows(PROVINCE, rows, read - 9 * 60)
    provinces.clear()

    LocalLayerService.tile(live_pip(), *LOW_TILES[1])

    (area,), held_read = provinces['pip_consultation_areas']
    assert area['cnsltn_area_guid'] == GUID
    assert held_read == read - 9 * 60
    with patch.object(LiveCache, 'get_rows') as get_rows:
        LocalLayerService.tile(live_pip(), *LOW_TILES[2])
    get_rows.assert_not_called()


def test_the_province_in_memory_lapses_with_its_read(app, session, live_cache, clock):
    """Ten minutes from the BCGW read, as in Redis, where it has gone by then too."""
    with province_of([an_area()]) as batches:
        LocalLayerService.tile(live_pip(), *LOW_TILES[0])
        clock.now += LIVE_CACHE_SECONDS
        live_cache.values.clear()
        LocalLayerService.tile(live_pip(), *LOW_TILES[0])

    assert batches.call_count == 2


def test_a_province_is_dropped_from_memory_when_its_ten_minutes_are_up(app, session, threads, provinces, clock):
    """Whether or not a tile asks for it again."""
    with province_of([an_area()]):
        LocalLayerService.tile(live_pip(), *LOW_TILES[0])

    timer, = threads.timers
    assert timer.interval == LIVE_CACHE_SECONDS
    assert timer.daemon
    timer.fire()
    assert not provinces


def test_a_newer_province_is_left_by_the_old_one_s_timer(app, session, live_cache, threads, provinces, clock):
    """It has its own."""
    with province_of([an_area()]):
        LocalLayerService.tile(live_pip(), *LOW_TILES[0])
        clock.now += LIVE_CACHE_SECONDS
        live_cache.values.clear()
        LocalLayerService.tile(live_pip(), *LOW_TILES[0])

    old, new = threads.timers
    old.fire()
    assert provinces['pip_consultation_areas'][1] == clock.now
    new.fire()
    assert not provinces


def test_a_province_with_no_timer_to_drop_it_is_not_kept(app, session, threads, provinces, monkeypatch):
    """The tile is still drawn."""
    def refuse():
        raise RuntimeError("can't start new thread")

    monkeypatch.setattr(threads, 'Timer', lambda *args: SimpleNamespace(start=refuse))
    with province_of([an_area()]):
        assert b'Taku River Tlingit First Nation' in LocalLayerService.tile(live_pip(), *LOW_TILES[0])

    assert not provinces


def test_a_province_whose_timer_fires_at_once_is_not_kept(app, threads, provinces, monkeypatch):
    """As one already at its ten minutes when held."""
    monkeypatch.setattr(threads, 'Timer', lambda interval, function, args: SimpleNamespace(
        daemon=False, start=lambda: function(*args)))

    service_module._hold(live_pip(), ([], time.time() - LIVE_CACHE_SECONDS))  # pylint: disable=protected-access

    assert not provinces


def test_a_province_redis_will_not_hold_is_served_from_memory(app, session, live_cache, monkeypatch):
    """Every tile is drawn from the one build, not each a read of BCGW in turn."""
    def refuse(*args, **kwargs):
        raise redis.ResponseError("OOM command not allowed when used memory > 'maxmemory'.")

    monkeypatch.setattr(live_cache, 'set', refuse)
    with province_of([an_area()]) as batches:
        for tile in LOW_TILES:
            assert b'Taku River Tlingit First Nation' in LocalLayerService.tile(live_pip(), *tile)

    batches.assert_called_once()


def test_the_province_s_ten_minutes_count_from_before_its_read(app, session, live_cache, clock):
    """A slow build leaves it less time, never more than BCGW agreed to."""
    def slow(*args, **kwargs):
        yield [an_area()]
        clock.now += 5 * 60

    with patch(BATCHES, side_effect=slow):
        LocalLayerService.tile(live_pip(), *LOW_TILES[0])

    assert live_cache.expiries['live:' + PROVINCE] == pytest.approx(LIVE_CACHE_SECONDS - 5 * 60, abs=2)


def test_an_area_smaller_than_the_simplification_is_kept(app, session):
    """About 40 by 55 m, under the 150 m tolerance: kept as a dot, not lost."""
    tiny = 'POLYGON((-123 49, -123 49.0005, -122.9995 49.0005, -122.9995 49, -123 49))'
    with province_of([an_area(tiny)]):
        LocalLayerService.tile(live_pip(), *LOW_TILES[0])

    (held,), _ = LiveCache.get_rows(PROVINCE)
    assert held['cnsltn_area_guid'] == GUID


def test_a_tile_s_box_takes_in_the_buffer_it_is_drawn_with():
    """So an area just past a seam is still sent."""
    pad = WEB_MERCATOR_HALF * MVT_BUFFER / MVT_EXTENT
    assert _tile_box(1, 0, 0) == pytest.approx((-WEB_MERCATOR_HALF - pad, -pad, pad, WEB_MERCATOR_HALF + pad))


def test_a_low_tile_is_sent_only_the_areas_it_meets(app, session):
    """Not the whole province for every tile."""
    far = {**an_area(FAR_SQUARE), 'cnsltn_area_guid': 'FAR'}
    with province_of([an_area(), far]), patch.object(
            LocalLayerService, '_encode', wraps=LocalLayerService._encode) as encode:
        tile = LocalLayerService.tile(live_pip(), *LOW_TILES[2])

    assert b'Taku River Tlingit First Nation' in tile
    assert encode.call_args.args[3]['cnsltn_area_guid'] == [GUID]


def test_a_low_tile_lives_no_longer_than_the_province_it_was_cut_from(app, session, live_cache, clock):
    """Nine minutes into the province's ten, its tiles get one."""
    with province_of([an_area()]):
        LocalLayerService.tile(live_pip(), *LOW_TILES[0])
    clock.now += 9 * 60

    LocalLayerService.tile(live_pip(), *LOW_TILES[1])

    assert live_cache.expiries['live:tile/pip_consultation_areas/7/20/43'] == pytest.approx(60, abs=2)


def test_a_province_read_ten_minutes_ago_is_not_held(app, session, live_cache):
    """Nothing is held past BCGW's limit, even for a second."""
    LiveCache.put_rows(PROVINCE, [], time.time() - LIVE_CACHE_SECONDS)

    assert live_cache.values == {}


def test_an_ageing_province_is_rebuilt_in_the_background_while_still_served(
        app, session, live_cache, threads, build_lock, provinces):
    """Checked on a held tile too, since a view that stays put asks for nothing new."""
    first = ageing_province(live_cache, LIVE_REFRESH_AHEAD_SECONDS)

    with province_of([{**an_area(), 'cnsltn_area_name': 'Renamed'}]) as batches:
        assert LocalLayerService.tile(live_pip(), *LOW_TILES[0]) == first
        batches.assert_not_called()
        refresh, = threads.started
        refresh()

    batches.assert_called_once()
    (held,), _ = LiveCache.get_rows(PROVINCE)
    assert held['cnsltn_area_name'] == 'Renamed'
    (in_memory,), _ = provinces['pip_consultation_areas']
    assert in_memory['cnsltn_area_name'] == 'Renamed'
    assert not build_lock.locked()


def test_a_province_with_time_left_is_not_rebuilt(app, session, live_cache, threads):
    """Nor read again before the refresh is due."""
    ageing_province(live_cache, LIVE_REFRESH_AHEAD_SECONDS + 1)

    with province_of([an_area()]) as batches:
        LocalLayerService.tile(live_pip(), *LOW_TILES[1])

    batches.assert_not_called()
    assert not threads.started


def test_no_refresh_is_started_while_a_build_runs(app, session, live_cache, threads, build_lock):
    """A build already running is enough."""
    first = ageing_province(live_cache, 60)
    build_lock.acquire()

    assert LocalLayerService.tile(live_pip(), *LOW_TILES[0]) == first
    assert not threads.started


def test_a_refresh_that_starts_while_a_build_runs_leaves_it_be(app, session, live_cache, threads, build_lock):
    """It neither reads BCGW again nor frees the other build's lock."""
    ageing_province(live_cache, 60)
    LocalLayerService.tile(live_pip(), *LOW_TILES[0])
    refresh, = threads.started
    build_lock.acquire()

    with province_of([an_area()]) as batches:
        refresh()

    batches.assert_not_called()
    assert build_lock.locked()


def test_a_fresh_province_in_memory_is_not_checked_in_redis(app, session, live_cache):
    """Its age is known here."""
    with province_of([an_area()]):
        LocalLayerService.tile(live_pip(), *LOW_TILES[0])

    with patch.object(LiveCache, 'seconds_left') as seconds_left:
        LocalLayerService.tile(live_pip(), *LOW_TILES[1])

    seconds_left.assert_not_called()


def test_an_ageing_province_is_not_rebuilt_while_redis_holds_a_newer_one(app, session, live_cache, threads):
    """As another pod's refresh would leave it."""
    ageing_province(live_cache, 60)
    live_cache.expiries['live:' + PROVINCE] = LIVE_CACHE_SECONDS - 60

    LocalLayerService.tile(live_pip(), *LOW_TILES[0])

    assert not threads.started


def test_a_refreshed_province_redis_will_not_hold_is_not_rebuilt_again(
        app, session, live_cache, threads, monkeypatch):
    """Redis's old copy still looks due, but the one in memory is new."""
    ageing_province(live_cache, 60)

    def refuse(*args, **kwargs):
        raise redis.TimeoutError('Timeout writing to socket')

    monkeypatch.setattr(live_cache, 'set', refuse)
    with province_of([an_area()]) as batches:
        LocalLayerService.tile(live_pip(), *LOW_TILES[0])
        threads.started[0]()
        for tile in LOW_TILES[1:]:
            LocalLayerService.tile(live_pip(), *tile)

    assert len(threads.started) == 1
    batches.assert_called_once()


def test_without_redis_an_ageing_province_is_refreshed_in_memory(app, session, monkeypatch, threads, provinces, clock):
    """Memory's copy is the only one, so its age decides."""
    monkeypatch.setattr(LiveCache, '_client', FakeRedis(down=True))
    with province_of([an_area()]):
        LocalLayerService.tile(live_pip(), *LOW_TILES[0])
    clock.now += LIVE_CACHE_SECONDS - 60

    with province_of([an_area()]) as batches:
        LocalLayerService.tile(live_pip(), *LOW_TILES[1])
        refresh, = threads.started
        refresh()

    batches.assert_called_once()
    assert provinces['pip_consultation_areas'][1] == clock.now


def test_a_province_is_rebuilt_once_however_many_refreshes_start(app, session, live_cache, threads):
    """The first rebuilds it; the rest find it fresh."""
    ageing_province(live_cache, 60)
    for tile in LOW_TILES:
        LocalLayerService.tile(live_pip(), *tile)

    with province_of([an_area()]) as batches:
        for refresh in threads.started:
            refresh()

    assert len(threads.started) == len(LOW_TILES)
    batches.assert_called_once()


def test_a_failed_refresh_keeps_the_province_and_frees_the_lock(
        app, session, live_cache, threads, build_lock, caplog, monkeypatch):
    """A later zoomed-out tile tries again."""
    # Alembic's fileConfig disables existing loggers once a test has run migrations.
    monkeypatch.setattr(app.logger, 'disabled', False)
    ageing_province(live_cache, 60)
    LocalLayerService.tile(live_pip(), *LOW_TILES[0])

    with patch(BATCHES, side_effect=ServiceUnavailableError('The BC Geographic Warehouse did not answer.')):
        threads.started[0]()

    assert LiveCache.get_rows(PROVINCE) is not None
    assert not build_lock.locked()
    assert 'Could not refresh the simplified pip_consultation_areas: ServiceUnavailableError' in caplog.text
    # Not straight away, though.
    LocalLayerService.tile(live_pip(), *LOW_TILES[0])
    assert len(threads.started) == 1


def test_a_refresh_that_cannot_start_still_serves_the_tile(app, session, live_cache, threads, caplog, monkeypatch):
    """And says so."""
    monkeypatch.setattr(app.logger, 'disabled', False)
    first = ageing_province(live_cache, 60)

    def refuse():
        raise RuntimeError("can't start new thread")

    monkeypatch.setattr(threads, 'Thread', lambda target, daemon: SimpleNamespace(start=refuse))

    assert LocalLayerService.tile(live_pip(), *LOW_TILES[0]) == first
    assert 'Could not refresh the simplified pip_consultation_areas: RuntimeError' in caplog.text


def test_a_slow_read_leaves_the_tile_less_time(app, session, live_cache, clock):
    """Its ten minutes count from the BCGW read, not from when it is stored."""
    def slow(*args, **kwargs):
        clock.now += 5 * 60
        return [an_area()]

    with patch(ROWS, side_effect=slow):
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


def test_without_redis_low_zooms_are_built_once_and_held_in_memory(app, session, monkeypatch):
    """Not a read of the whole province for every zoomed-out tile."""
    monkeypatch.setattr(LiveCache, '_client', FakeRedis(down=True))

    with province_of([an_area()]) as batches:
        for tile in LOW_TILES:
            assert b'Taku River Tlingit First Nation' in LocalLayerService.tile(live_pip(), *tile)

    batches.assert_called_once()


def test_a_live_tile_is_not_stored_by_the_browser(app, client, jwt, session):
    """Redis holds it as long as BCGW allows, so the browser may add nothing."""
    with patch(ROWS, return_value=[an_area()]):
        response = client.get(f'{ENDPOINT}/tiles/10/162/351', headers=factory_auth_header(jwt))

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


@pytest.mark.parametrize('style_zoom, drawn_from', [(6, 6), (3, 6), (10, 10)])
def test_a_live_layer_is_drawn_from_its_style_s_zoom_down_to_six(app, session, style_zoom, drawn_from):
    """Zoom 6, as the hosted copy was; below it a tile is empty, which the panel says to zoom in for."""
    db.session.execute(
        text("""
            INSERT INTO cache.local_layer_styles (object_name, source_layer, style, manifest)
            VALUES (:name, 'pip_consultation_areas', :style, '{}')
        """),
        {'name': PIP_OBJECT_NAME, 'style': f'{{"source": {{"minZoom": {style_zoom}}}, "layers": []}}'},
    )

    assert LocalLayerService.style(PIP_OBJECT_NAME)['source']['min_zoom'] == drawn_from


def test_a_live_layer_is_dated_by_the_warehouse(app, client, jwt, session):
    """Not by our load history."""
    with patch(ROWS, return_value=[{'updated': datetime(2026, 11, 30)}]):
        response = client.get(ENDPOINT, headers=factory_auth_header(jwt))

    assert response.json['lastUpdated'].startswith('2026-11-30')


def test_a_live_layer_is_never_asked_for_by_a_user_it_refuses(app, client, jwt, session):
    """BCGW trusts us to check, so the check comes first."""
    endpoints = ('', '/style', '/tiles/10/162/351', f'/features/{GUID}')
    headers = factory_auth_header(jwt, non_idir_claims())

    with patch(ROWS) as rows:
        answers = [client.get(f'{ENDPOINT}{path}', headers=headers).status_code for path in endpoints]

    assert answers == [HTTPStatus.NOT_FOUND] * 4
    rows.assert_not_called()


def test_an_unreachable_warehouse_is_unavailable(app, client, jwt, session):
    """A 503, not an empty tile that reads as no areas here."""
    with patch(ROWS, side_effect=ServiceUnavailableError('down')):
        response = client.get(f'{ENDPOINT}/tiles/10/162/351', headers=factory_auth_header(jwt))

    assert response.status_code == HTTPStatus.SERVICE_UNAVAILABLE


LAYER_PATHS = ('', '/style', '/tiles/10/162/351', f'/features/{GUID}')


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
