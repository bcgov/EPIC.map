# Copyright © 2024 Province of British Columbia
#
# Licensed under the Apache License, Version 2.0 (the 'License');
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an 'AS IS' BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.
"""Tests for the BCGW WFS client.

Every warehouse call is stubbed - the session's `get` is what stands in for the
warehouse - so the suite does not depend on openmaps being up, or on what it
holds today.
"""

import json
import threading
import time
from unittest.mock import patch

import pytest
import requests

from map_api.exceptions import ServiceUnavailableError
from map_api.services.bcgw_service import IN_FLIGHT, UNAVAILABLE_MESSAGE, BcgwService
from map_api.utils.cache import cache
from map_api.utils.constant import (
    BC_EXTENT, BCGW_BOUNDS_BYTE_LIMIT, BCGW_CAPABILITIES_BYTE_LIMIT, BCGW_GEOMETRY_BYTE_LIMIT, BCGW_READ_CHUNK_BYTES,
    BCGW_STYLE_BYTE_LIMIT, BCGW_WFS_TIMEOUT_SECONDS, BCGW_WHATS_HERE_BYTE_LIMIT, NEAREST_SEARCH_WINDOWS_DEGREES)


OBJECT_NAME = 'WHSE_ADMIN_BOUNDARIES.CLAB_INDIAN_RESERVES'


@pytest.fixture(autouse=True)
def _empty_cache(app):
    """Start every test with nothing remembered.

    The cache is process wide, so without this one test's answer is another
    test's silent pass.
    """
    with app.app_context():
        cache.clear()


def _point_feature(lon, lat):
    return {'geometry': {'type': 'Point', 'coordinates': [lon, lat]}}


def _polygon_feature(points):
    return {'geometry': {'type': 'Polygon', 'coordinates': [[list(p) for p in points]]}}


def _exception_report(code='InvalidParameterValue', locator='typeName'):
    """Return the report openmaps sends for a typeName it does not publish."""
    return (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<ows:ExceptionReport xmlns:ows="http://www.opengis.net/ows/1.1" version="2.0.0">'
        f'<ows:Exception exceptionCode="{code}" locator="{locator}"/>'
        '</ows:ExceptionReport>'
    )


def _hits(matched):
    """Return a resultType=hits FeatureCollection, XML whatever was asked for."""
    return f'<wfs:FeatureCollection numberMatched="{matched}" numberReturned="0"/>'


class _Response:
    """Just enough of a streamed requests.Response for the client."""

    def __init__(self, body):
        self.body = body.encode('utf-8')

    def __enter__(self):
        return self

    def __exit__(self, *_exc):
        return False

    def raise_for_status(self):
        """Treat a stubbed response as a 200."""

    def iter_content(self, chunk_size):
        """Hand the body back the way urllib3 would, a chunk at a time."""
        for start in range(0, len(self.body), chunk_size):
            yield self.body[start:start + chunk_size]


def _answers(*payloads):
    """Stub requests.get, one canned payload per call, and record the calls.

    A dict is a GeoJSON body, an int a hits count, a string a raw body. One
    payload per expected call and no repeating of the last: a search that runs
    past the end is asking the warehouse something the test did not intend, and
    that is worth failing on rather than answering.
    """
    calls = []

    def body_for(payload):
        if isinstance(payload, dict):
            return json.dumps(payload)
        if isinstance(payload, int):
            return _hits(payload)
        return payload

    def get(url, params=None, timeout=None, stream=None):  # pylint: disable=unused-argument
        calls.append(params or {})
        assert len(calls) <= len(payloads), f'unexpected call {len(calls)} to the warehouse'
        return _Response(body_for(payloads[len(calls) - 1]))

    return get, calls


def _nothing_near(last):
    """Payloads for a search that finds nothing until the unfiltered fallback."""
    empty_windows = [0] * (len(NEAREST_SEARCH_WINDOWS_DEGREES) - 1)
    return [{'features': []}, *empty_windows, last]


def test_asks_for_one_feature_in_the_closest_window(app):
    """A window of geometry is hundreds of kilobytes this pod would carry."""
    get, calls = _answers({'features': [_point_feature(-123.0, 49.0)]})

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        bounds = BcgwService.nearest_feature_bounds(OBJECT_NAME, -123.0, 49.0)

    assert bounds == [-123.0, 49.0, -123.0, 49.0]
    assert calls[0]['count'] == 1
    assert 'resultType' not in calls[0]


def test_bounds_span_the_whole_feature(app):
    """A polygon zooms to all of itself, not to the vertex that was found."""
    ring = [(-121.0, 56.0), (-121.0, 55.0), (-119.0, 55.0), (-119.0, 56.0), (-121.0, 56.0)]
    get, _ = _answers({'features': [_polygon_feature(ring)]})

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        bounds = BcgwService.nearest_feature_bounds(OBJECT_NAME, -120.0, 55.5)

    assert bounds == [-121.0, 55.0, -119.0, 56.0]


def test_widening_costs_one_count_per_window_and_one_feature_in_all(app):
    """Counts say which way to travel; geometry says where to stop."""
    near_empty = {'features': []}
    found = {'features': [_point_feature(-119.5, 52.5)]}
    get, calls = _answers(near_empty, 0, 3, found)

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        bounds = BcgwService.nearest_feature_bounds(OBJECT_NAME, -123.0, 49.0)

    assert bounds == [-119.5, 52.5, -119.5, 52.5]
    # A count per window, then geometry once - for the window that answered yes.
    assert [call.get('resultType') for call in calls] == [None, 'hits', 'hits', None]
    # Each retry asks about a wider box than the one before it.
    widths = [float(call['bbox'].split(',')[2]) - float(call['bbox'].split(',')[0])
              for call in calls[:3]]
    assert widths == sorted(widths) and widths[0] < widths[-1]


def test_a_wider_window_does_not_send_the_camera_back_where_it_started(app):
    """The window is centred on the user - the one place already ruled out.

    Framing it and then zooming to the layer's floor lands on the user's own
    centre, which the closest hop has just proved holds nothing of this layer.
    """
    near_empty = {'features': []}
    elsewhere = {'features': [_point_feature(-119.5, 52.5)]}
    get, _ = _answers(near_empty, 0, 3, elsewhere)

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        west, south, east, north = BcgwService.nearest_feature_bounds(
            OBJECT_NAME, -123.0, 49.0
        )

    centre = ((west + east) / 2, (south + north) / 2)
    assert centre != (-123.0, 49.0)
    assert centre == (-119.5, 52.5)


def test_a_wider_window_frames_a_feature_too_heavy_to_measure(app):
    """The window is still the fallback, just no longer the first answer."""
    near_empty = {'features': []}
    oversized = 'x' * (BCGW_GEOMETRY_BYTE_LIMIT + 1)
    get, _ = _answers(near_empty, 0, 3, oversized)

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        bounds = BcgwService.nearest_feature_bounds(OBJECT_NAME, -123.0, 49.0)

    third = NEAREST_SEARCH_WINDOWS_DEGREES[2]
    assert bounds == [-123.0 - third, 49.0 - third, -123.0 + third, 49.0 + third]


def test_falls_back_to_the_first_feature_when_none_are_near(app):
    """A layer with nothing nearby still has somewhere worth looking."""
    elsewhere = {'features': [_point_feature(-114.1, 49.1)]}
    # An empty closest window, then a zero count per widening, then the fallback.
    get, calls = _answers(*_nothing_near(elsewhere))

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        bounds = BcgwService.nearest_feature_bounds(OBJECT_NAME, -160.0, 20.0)

    assert bounds == [-114.1, 49.1, -114.1, 49.1]
    # The fallback is the only call that does not constrain the search area.
    assert 'bbox' not in calls[-1]
    assert calls[-1]['count'] == 1


def test_an_answer_past_the_byte_cap_frames_the_window(app):
    """A polygon too heavy to parse still points the camera the right way."""
    get, _ = _answers('x' * (BCGW_GEOMETRY_BYTE_LIMIT + 1))

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        bounds = BcgwService.nearest_feature_bounds(OBJECT_NAME, -123.0, 49.0)

    nearest = NEAREST_SEARCH_WINDOWS_DEGREES[0]
    assert bounds == [-123.0 - nearest, 49.0 - nearest, -123.0 + nearest, 49.0 + nearest]


def test_an_oversized_fallback_lands_in_the_province(app):
    """The last resort cannot measure a giant feature, so it frames all of BC."""
    oversized = 'x' * (BCGW_GEOMETRY_BYTE_LIMIT + 1)
    get, _ = _answers(*_nothing_near(oversized))

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        bounds = BcgwService.nearest_feature_bounds(OBJECT_NAME, -160.0, 20.0)

    assert bounds == list(BC_EXTENT)


def test_returns_none_when_the_layer_has_no_features(app):
    """An empty layer is an answer, not an error."""
    get, _ = _answers(*_nothing_near({'features': []}))

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        assert BcgwService.nearest_feature_bounds(OBJECT_NAME, -123.0, 49.0) is None


def test_a_json_body_that_is_not_a_feature_collection_is_no_features(app):
    """The shape is what to trust: a 200 does not promise a feature collection."""
    get, _ = _answers(*_nothing_near({'totalFeatures': 'unknown'}))

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        assert BcgwService.nearest_feature_bounds(OBJECT_NAME, -123.0, 49.0) is None


def test_a_layer_with_no_wfs_is_no_features_rather_than_an_outage(app):
    """A layer published as WMS tiles but no WFS feature type answers this way.

    An OWS exception report, as XML, with a 200, however the output format was
    asked for - so nothing but the body says anything is wrong. Parsed as the
    GeoJSON it is not it raises, and the user is told the warehouse is down and
    to try again, which cannot start working. The honest answer is that there is
    nothing to zoom to, and it is worth caching rather than re-asking.
    """
    hops = len(NEAREST_SEARCH_WINDOWS_DEGREES) + 1
    get, calls = _answers(*[_exception_report()] * hops)

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        assert BcgwService.nearest_feature_bounds(OBJECT_NAME, -123.0, 49.0) is None
        # Asked once, not once per press: _answers fails on a call past the end.
        assert BcgwService.nearest_feature_bounds(OBJECT_NAME, -123.0, 49.0) is None

    assert len(calls) == hops


def test_asks_for_longitude_first(app):
    """The axis order is spelled out, or WFS 2.0 reads the box latitude first."""
    get, calls = _answers({'features': [_point_feature(-123.0, 49.0)]})

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        BcgwService.nearest_feature_bounds(OBJECT_NAME, -123.0, 49.0)

    west, south, east, north, crs = calls[0]['bbox'].split(',')
    assert crs == 'urn:ogc:def:crs:OGC:1.3:CRS84'
    assert float(west) < float(east) < 0      # longitudes, west of Greenwich
    assert 0 < float(south) < float(north)    # latitudes, north of the equator


class _Clock:
    """A monotonic clock the test moves itself, in place of the wall one."""

    def __init__(self):
        self.now = 0.0

    def __call__(self):
        return self.now


class _DrippingResponse(_Response):
    """A warehouse that answers, slowly enough to never trip a read timeout.

    This is the shape of the stall that matters: `timeout` bounds the wait for
    the next piece of an answer, so a sender that keeps sending holds the
    connection however long it likes.
    """

    def __init__(self, body, clock, seconds_per_chunk):
        super().__init__(body)
        self.clock = clock
        self.seconds_per_chunk = seconds_per_chunk

    def iter_content(self, chunk_size):
        for chunk in super().iter_content(chunk_size):
            self.clock.now += self.seconds_per_chunk
            yield chunk


def test_a_warehouse_that_drips_its_answer_is_given_up_on(app):
    """One hop cannot outlast the timeout, whatever the warehouse is doing."""
    clock = _Clock()
    # Comfortably inside the byte cap, so it is the clock that stops this and
    # not the size of the answer.
    body = 'x' * (BCGW_READ_CHUNK_BYTES * 3)
    seconds_per_chunk = BCGW_WFS_TIMEOUT_SECONDS

    def get(url, params=None, timeout=None, stream=None):  # pylint: disable=unused-argument
        return _DrippingResponse(body, clock, seconds_per_chunk)

    with app.app_context(), \
            patch('map_api.services.bcgw_service.time.monotonic', clock), \
            patch('map_api.services.bcgw_service.SESSION.get', get), \
            pytest.raises(ServiceUnavailableError):
        BcgwService.nearest_feature_bounds(OBJECT_NAME, -123.0, 49.0)

    assert clock.now <= BCGW_WFS_TIMEOUT_SECONDS * 2


def test_an_answer_that_arrives_in_time_is_read_to_the_end(app):
    """The cap is on the clock, not on how many pieces an answer arrives in."""
    clock = _Clock()
    feature = json.dumps({'features': [_point_feature(-123.0, 49.0)]})
    body = feature + ' ' * (BCGW_READ_CHUNK_BYTES * 3)

    def get(url, params=None, timeout=None, stream=None):  # pylint: disable=unused-argument
        return _DrippingResponse(body, clock, 0.5)

    with app.app_context(), \
            patch('map_api.services.bcgw_service.time.monotonic', clock), \
            patch('map_api.services.bcgw_service.SESSION.get', get):
        bounds = BcgwService.nearest_feature_bounds(OBJECT_NAME, -123.0, 49.0)

    assert bounds == [-123.0, 49.0, -123.0, 49.0]


def test_a_warehouse_outage_is_reported_as_unavailable(app):
    """A refused call becomes a 503, not a 500."""
    def get(url, params=None, timeout=None, stream=None):  # pylint: disable=unused-argument
        raise requests.ConnectionError('openmaps is down')

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        with pytest.raises(ServiceUnavailableError):
            BcgwService.nearest_feature_bounds(OBJECT_NAME, -123.0, 49.0)


def test_a_second_caller_nearby_is_served_from_memory(app):
    """The warehouse is asked once for a neighbourhood, not once per user."""
    get, calls = _answers({'features': [_point_feature(-123.0, 49.0)]})

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        first = BcgwService.nearest_feature_bounds(OBJECT_NAME, -123.02, 49.02)
        second = BcgwService.nearest_feature_bounds(OBJECT_NAME, -123.03, 49.01)

    assert first == second
    assert len(calls) == 1


def test_a_caller_far_away_is_not_served_the_wrong_answer(app):
    """Bucketing shares an answer between neighbours, not across the province."""
    found = {'features': [_point_feature(-123.0, 49.0)]}
    get, calls = _answers(found, found)

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        BcgwService.nearest_feature_bounds(OBJECT_NAME, -123.0, 49.0)
        BcgwService.nearest_feature_bounds(OBJECT_NAME, -118.0, 54.0)

    assert len(calls) == 2


def test_a_layer_with_nothing_is_remembered_too(app):
    """Otherwise every press re-runs the full widening search for nothing."""
    get, calls = _answers(*_nothing_near({'features': []}))

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        assert BcgwService.nearest_feature_bounds(OBJECT_NAME, -123.0, 49.0) is None
        assert BcgwService.nearest_feature_bounds(OBJECT_NAME, -123.0, 49.0) is None

    # One widening search, not two.
    assert len(calls) == len(NEAREST_SEARCH_WINDOWS_DEGREES) + 1


def test_an_empty_layer_is_searched_once_however_far_the_user_pans(app):
    """Nothing anywhere is true of the layer, not of the neighbourhood.

    Without this the whole widening search runs again for every quarter degree
    the user moves, to reach an answer the pod already has.
    """
    get, calls = _answers(*_nothing_near({'features': []}))

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        assert BcgwService.nearest_feature_bounds(OBJECT_NAME, -123.0, 49.0) is None
        assert BcgwService.nearest_feature_bounds(OBJECT_NAME, -118.0, 54.0) is None

    assert len(calls) == len(NEAREST_SEARCH_WINDOWS_DEGREES) + 1


def test_the_fallback_feature_is_not_fetched_once_per_neighbourhood(app):
    """Which row the table starts with does not depend on where the user is."""
    elsewhere = {'features': [_point_feature(-114.1, 49.1)]}
    # A full search from one place, then the widening hops alone from another:
    # the unfiltered fallback is answered from what the first search stored.
    empty_windows = [0] * (len(NEAREST_SEARCH_WINDOWS_DEGREES) - 1)
    get, calls = _answers(
        {'features': []}, *empty_windows, elsewhere,
        {'features': []}, *empty_windows,
    )

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        first = BcgwService.nearest_feature_bounds(OBJECT_NAME, -160.0, 20.0)
        second = BcgwService.nearest_feature_bounds(OBJECT_NAME, -150.0, 25.0)

    assert first == second == [-114.1, 49.1, -114.1, 49.1]
    assert sum('bbox' not in call for call in calls) == 1


def test_threads_asking_the_same_question_run_one_search(app):
    """Eight threads on one button must not be eight searches of the warehouse.

    The cache is only written once a search finishes, so without the lock every
    thread that arrives first misses and goes to the warehouse itself.
    """
    started = threading.Barrier(2, timeout=5)
    get, calls = _answers({'features': [_point_feature(-123.0, 49.0)]})

    def slow_get(*args, **kwargs):
        # Hold the warehouse open long enough that the other thread is certainly
        # inside nearest_feature_bounds rather than merely about to be.
        time.sleep(0.2)
        return get(*args, **kwargs)

    results = []

    def press():
        with app.app_context():
            started.wait()
            results.append(BcgwService.nearest_feature_bounds(OBJECT_NAME, -123.0, 49.0))

    with patch('map_api.services.bcgw_service.SESSION.get', slow_get):
        threads = [threading.Thread(target=press) for _ in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=10)

    assert results == [[-123.0, 49.0, -123.0, 49.0]] * 2
    assert len(calls) == 1


def test_a_thread_that_gives_up_waiting_says_so_rather_than_searching(app):
    """The wait is bounded, and giving up must not become a second search.

    Eight threads parked behind one slow warehouse call is the pod serving
    nothing, sign-in included - the failure the thread count exists to prevent.
    A thread that runs out of patience releases its slot and asks the caller to
    try again, by which time the answer is usually cached.
    """
    inside = threading.Event()
    get, calls = _answers({'features': [_point_feature(-123.0, 49.0)]})

    def slow_get(*args, **kwargs):
        inside.set()
        time.sleep(0.5)
        return get(*args, **kwargs)

    searched = []

    def search():
        with app.app_context():
            searched.append(BcgwService.nearest_feature_bounds(OBJECT_NAME, -123.0, 49.0))

    with patch('map_api.services.bcgw_service.SESSION.get', slow_get), \
            patch('map_api.services.bcgw_service.BCGW_SINGLE_FLIGHT_WAIT_SECONDS', 0.05):
        searcher = threading.Thread(target=search)
        searcher.start()
        assert inside.wait(timeout=5), 'the first thread never reached the warehouse'

        with app.app_context(), pytest.raises(ServiceUnavailableError):
            BcgwService.nearest_feature_bounds(OBJECT_NAME, -123.0, 49.0)

        searcher.join(timeout=10)

    assert len(calls) == 1
    assert searched == [[-123.0, 49.0, -123.0, 49.0]]


def test_a_finished_search_leaves_no_lock_behind(app):
    """Otherwise the lock map grows with the day's traffic rather than its load."""
    get, _ = _answers({'features': [_point_feature(-123.0, 49.0)]})

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        BcgwService.nearest_feature_bounds(OBJECT_NAME, -123.0, 49.0)

    assert not IN_FLIGHT


def _held_lock(key):
    """Hold the in-flight lock for `key`, standing in for a thread mid-search.

    Deterministic where a second thread is not: the wait expires because the
    lock is held, at no particular moment and with no sleep to tune.
    """
    lock = threading.Lock()
    lock.acquire()
    IN_FLIGHT[key] = lock
    return lock


def _release(key, lock):
    """Put the lock map back, so a later test still finds it empty."""
    lock.release()
    IN_FLIGHT.pop(key, None)


def test_a_thread_that_gives_up_waiting_takes_an_answer_that_landed_meanwhile(app):
    """Giving up on the lock is not giving up on the answer.

    The search stores its answer before releasing, so a thread whose wait
    expires in that window has the answer available to it. Reading the cache
    once more before failing is what turns that into a hit rather than a 503 the
    user did not need to see.
    """
    key = BcgwService._cache_key(OBJECT_NAME, -123.0, 49.0)  # pylint: disable=protected-access
    bounds = [-123.0, 49.0, -123.0, 49.0]
    lock = _held_lock(key)

    def never(*_args, **_kwargs):
        raise AssertionError('the warehouse was asked despite a cached answer')

    try:
        with app.app_context(), \
                patch('map_api.services.bcgw_service.SESSION.get', never), \
                patch('map_api.services.bcgw_service.BCGW_SINGLE_FLIGHT_WAIT_SECONDS', 0.01), \
                patch.object(cache, 'get', side_effect=[None, bounds]):
            assert BcgwService.nearest_feature_bounds(OBJECT_NAME, -123.0, 49.0) == bounds
    finally:
        _release(key, lock)


def test_a_search_that_runs_out_of_budget_stops_widening(app):
    """The budget bounds the sequence of hops, not just each one.

    Four windows at the per-request timeout is a multiple of it, and gunicorn
    does not fail a request that slow - it kills the worker, taking every other
    request on the pod with it.
    """
    get, calls = _answers({'features': []}, {'features': [_point_feature(-120.0, 55.0)]})

    with app.app_context(), \
            patch('map_api.services.bcgw_service.SESSION.get', get), \
            patch('map_api.services.bcgw_service.BCGW_SEARCH_BUDGET_SECONDS', -1):
        assert BcgwService.nearest_feature_bounds(OBJECT_NAME, -123.0, 49.0) == [
            -120.0, 55.0, -120.0, 55.0
        ]

    # The closest window, then the unfiltered fallback. None of the widening
    # hops in between, which is the whole point of the budget.
    assert len(calls) == 2


def test_a_body_that_is_neither_geojson_nor_a_report_is_an_outage(app):
    """A proxy's error page arrives as a 200 carrying HTML, and is not an answer.

    Unlike an OWS exception report - which says the layer has no features - this
    says nothing about the layer, so there is nothing to cache and a 503 is the
    honest reply.
    """
    get, _ = _answers('<html><head><title>502 Bad Gateway</title></head></html>')

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        with pytest.raises(ServiceUnavailableError):
            BcgwService.nearest_feature_bounds(OBJECT_NAME, -123.0, 49.0)


def test_a_feature_with_no_geometry_frames_the_window_instead(app):
    """A row the warehouse publishes without geometry still says where to look.

    There is nothing in it to measure, but it was returned for this window, so
    the window is the answer - the same fallback a feature too heavy to carry
    takes.
    """
    get, _ = _answers({'features': [{'type': 'Feature', 'geometry': None}]})

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        bounds = BcgwService.nearest_feature_bounds(OBJECT_NAME, -123.0, 49.0)

    near = NEAREST_SEARCH_WINDOWS_DEGREES[0]
    assert bounds == [-123.0 - near, 49.0 - near, -123.0 + near, 49.0 + near]


def _capabilities(*denominators):
    """Return a WMS 1.3.0 capabilities document carrying these scale limits."""
    rules = ''.join(
        f'<MaxScaleDenominator>{value}</MaxScaleDenominator>' for value in denominators
    )
    return f'<WMS_Capabilities><Layer><Name>pub:x</Name>{rules}</Layer></WMS_Capabilities>'


def test_min_zoom_comes_from_the_published_scale(app):
    """1:250,000 is zoom 11, which is where the live service starts drawing."""
    get, calls = _answers(_capabilities(250000.0))

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        assert BcgwService.layer_min_zoom(OBJECT_NAME) == 11

    assert calls[0]['request'] == 'GetCapabilities'
    # 1.1.1 carries the same limit as a ScaleHint in metres per pixel, which
    # would only need converting back again.
    assert calls[0]['version'] == '1.3.0'


def test_a_layer_with_no_declared_limit_draws_at_every_zoom(app):
    """None, not zero: the caller has to tell "no floor" from "floor of zero"."""
    get, _ = _answers('<WMS_Capabilities><Layer><Name>pub:x</Name></Layer></WMS_Capabilities>')

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        assert BcgwService.layer_min_zoom(OBJECT_NAME) is None


def test_the_loosest_rule_sets_the_floor(app):
    """A style with a limit per rule starts drawing when the first one does."""
    get, _ = _answers(_capabilities(50000.0, 2000000.0, 250000.0))

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        # 1:2,000,000 is the loosest, so zoom 8 rather than the 13 of 1:50,000.
        assert BcgwService.layer_min_zoom(OBJECT_NAME) == 8


def test_a_scale_no_zoom_can_reach_is_clamped(app):
    """A floor past zoom 24 is one MapLibre refuses, and never drawn is honest."""
    get, _ = _answers(_capabilities(0.5))

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        assert BcgwService.layer_min_zoom(OBJECT_NAME) == 24


def test_a_declared_scale_is_asked_for_once_per_layer(app):
    """It comes out of a published style, so it does not change between presses."""
    get, calls = _answers(_capabilities(250000.0))

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        assert BcgwService.layer_min_zoom(OBJECT_NAME) == 11
        assert BcgwService.layer_min_zoom(OBJECT_NAME) == 11

    assert len(calls) == 1


def test_no_limit_is_remembered_too(app):
    """Otherwise the layers that draw everywhere are the ones re-asked about."""
    get, calls = _answers('<WMS_Capabilities><Layer><Name>pub:x</Name></Layer></WMS_Capabilities>')

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        assert BcgwService.layer_min_zoom(OBJECT_NAME) is None
        assert BcgwService.layer_min_zoom(OBJECT_NAME) is None

    assert len(calls) == 1


def test_a_scale_in_scientific_notation_is_read(app):
    """The warehouse writes some of these as 1.2E7, and most of them that way.

    A limit missed here does not fail - it reads as "no limit", which draws the
    layer at a zoom the server will only ever answer with a blank tile. That is
    the exact fault this endpoint exists to remove, so it is worth pinning.
    """
    get, _ = _answers(_capabilities('1.2E7'))

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        # 1:12,000,000, which the live service draws from z5.
        assert BcgwService.layer_min_zoom(OBJECT_NAME) == 5


def test_threads_asking_for_one_layers_scale_read_it_once(app):
    """The widget asks for every applied layer at once, so a cold cache is a burst.

    Without the lock each thread misses, and one panel opening becomes one
    GetCapabilities per layer per thread rather than per layer.
    """
    started = threading.Barrier(2, timeout=5)
    get, calls = _answers(_capabilities(250000.0))

    def slow_get(*args, **kwargs):
        time.sleep(0.2)
        return get(*args, **kwargs)

    results = []

    def ask():
        with app.app_context():
            started.wait()
            results.append(BcgwService.layer_min_zoom(OBJECT_NAME))

    with patch('map_api.services.bcgw_service.SESSION.get', slow_get):
        threads = [threading.Thread(target=ask) for _ in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=10)

    assert results == [11, 11]
    assert len(calls) == 1
    assert not IN_FLIGHT


def test_a_truncated_capabilities_document_is_not_read_as_no_limit(app):
    """The geometry cap must not reach the document that carries the floor.

    "No limit" is the reading that draws a layer at zooms openmaps only answers
    with a blank tile, which is the exact fault this endpoint exists to remove.
    A document too long to read is a 503, and nothing is remembered.
    """
    oversized = '<WMS_Capabilities>' + 'x' * (BCGW_CAPABILITIES_BYTE_LIMIT + 1)
    get, calls = _answers(oversized, _capabilities(250000.0))

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        with pytest.raises(ServiceUnavailableError):
            BcgwService.layer_min_zoom(OBJECT_NAME)

        # Nothing was stored, so the next caller reads the document rather than
        # being handed a floor that was never in it.
        assert BcgwService.layer_min_zoom(OBJECT_NAME) == 11

    assert len(calls) == 2


def test_a_capabilities_document_heavier_than_a_feature_is_still_read(app):
    """The two caps are different sizes on purpose, and this is the gap between.

    A document past what a feature is allowed to weigh is not by itself a
    document worth abandoning - there is no window to fall back on here, only
    the floor the document carries.
    """
    padding = 'x' * (BCGW_GEOMETRY_BYTE_LIMIT + 1)
    body = (
        f'<WMS_Capabilities><Layer><Name>pub:x</Name><Abstract>{padding}</Abstract>'
        '<MaxScaleDenominator>250000.0</MaxScaleDenominator></Layer></WMS_Capabilities>'
    )
    get, _ = _answers(body)

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        assert BcgwService.layer_min_zoom(OBJECT_NAME) == 11


def test_the_conversion_is_not_off_by_a_zoom_level(app):
    """Both of these draw a level before the 256 pixel scale set would say.

    MapLibre's zoom 0 spans 512 pixels rather than 256, and GeoServer reads the
    scale off the projected bounding box with no latitude term. Get either wrong
    and most layers still land on the right zoom, so these two are the regression
    test: openmaps was asked, and draws them from exactly these zooms.
    """
    get, _ = _answers(_capabilities(2500000.0))
    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        assert BcgwService.layer_min_zoom(OBJECT_NAME) == 7

    cache.clear()

    get, _ = _answers(_capabilities(35000000.0))
    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        assert BcgwService.layer_min_zoom(OBJECT_NAME) == 3


def test_a_thread_that_gives_up_on_a_scale_lookup_says_so(app):
    """The bounded wait applies to this lookup too, and giving up is a 503."""
    key = BcgwService._min_zoom_key(OBJECT_NAME)  # pylint: disable=protected-access
    lock = _held_lock(key)

    try:
        with app.app_context(), patch('map_api.services.bcgw_service.BCGW_SINGLE_FLIGHT_WAIT_SECONDS', 0.01):
            with pytest.raises(ServiceUnavailableError):
                BcgwService.layer_min_zoom(OBJECT_NAME)
    finally:
        _release(key, lock)


CLICK = (-123.101, 49.299, -123.099, 49.301)


def _schema(geometry='SHAPE', attributes=('NAME', 'AREA')):
    """Return a DescribeFeatureType answer, as openmaps sends it in JSON."""
    columns = [{'name': name, 'type': 'xsd:string'} for name in attributes]
    columns.insert(1, {'name': geometry, 'type': 'gml:Geometry'})
    return {'featureTypes': [{'typeName': OBJECT_NAME, 'properties': columns}]}


def _style(*label_columns):
    """Return a published style whose TextSymbolizer labels with those columns."""
    labels = ''.join(
        f'<ogc:PropertyName>{column}</ogc:PropertyName>' for column in label_columns
    )
    text = (
        f'<sld:TextSymbolizer><sld:Label>{labels}</sld:Label></sld:TextSymbolizer>'
        if labels else ''
    )
    return (
        '<sld:StyledLayerDescriptor xmlns:sld="http://www.opengis.net/sld" '
        'xmlns:ogc="http://www.opengis.net/ogc" version="1.0.0"><sld:NamedLayer>'
        f'<sld:UserStyle><sld:FeatureTypeStyle><sld:Rule>{text}</sld:Rule>'
        '</sld:FeatureTypeStyle></sld:UserStyle>'
        '</sld:NamedLayer></sld:StyledLayerDescriptor>'
    )


def _with_feature(fid='WHSE_ADMIN_BOUNDARIES.CLAB_INDIAN_RESERVES.7', geometry=True):
    """Return a GetFeature answer holding one feature."""
    feature = {
        'id': fid,
        'properties': {'NAME': 'Musqueam 2', 'AREA': 190.5},
        'geometry': {'type': 'Point', 'coordinates': [-123.1, 49.3]} if geometry else None,
    }
    return {'features': [feature]}


def test_metadata_filters_on_the_geometry_itself_in_degrees(app):
    """INTERSECTS on the named column, with an SRID, rather than a WFS bbox."""
    get, calls = _answers(_schema(), _with_feature(), _style('NAME'))

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        feature = BcgwService.metadata(OBJECT_NAME, CLICK)

    assert calls[0]['request'] == 'DescribeFeatureType'
    cql = calls[1]['cql_filter']
    assert cql.startswith('INTERSECTS(SHAPE, SRID=4326;POLYGON((-123.101 49.299, ')
    assert 'bbox' not in calls[1]
    assert calls[1]['count'] == 1
    assert feature == {
        'id': 'WHSE_ADMIN_BOUNDARIES.CLAB_INDIAN_RESERVES.7',
        'name': 'Musqueam 2',
        'properties': [
            {'name': 'NAME', 'value': 'Musqueam 2'},
            {'name': 'AREA', 'value': 190.5},
        ],
        'geometry': {'type': 'Point', 'coordinates': [-123.1, 49.3]},
        'bounds': [-123.1, 49.3, -123.1, 49.3],
    }


def test_metadata_asks_for_the_schema_once_per_layer(app):
    """Columns do not move with the click, so the second click costs one hop."""
    get, calls = _answers(_schema(), _with_feature(), _style('NAME'), _with_feature())

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        BcgwService.metadata(OBJECT_NAME, CLICK)
        BcgwService.metadata(OBJECT_NAME, CLICK)

    assert [call['request'] for call in calls] == [
        'DescribeFeatureType', 'GetFeature', 'GetStyles', 'GetFeature'
    ]


def test_metadata_nothing_at_the_point_is_none(app):
    """An empty click is no feature, not an error."""
    get, _calls = _answers(_schema(), {'features': []})

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        assert BcgwService.metadata(OBJECT_NAME, CLICK) is None


def test_metadata_a_heavy_feature_still_has_its_attributes(app):
    """Past the byte cap the feature is asked for again, without its geometry."""
    too_heavy = 'x' * (BCGW_GEOMETRY_BYTE_LIMIT + 1)
    get, calls = _answers(_schema(), too_heavy, _with_feature(geometry=False), _style('NAME'))

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        feature = BcgwService.metadata(OBJECT_NAME, CLICK)

    assert calls[2]['propertyName'] == 'NAME,AREA'
    assert feature['id'] == 'WHSE_ADMIN_BOUNDARIES.CLAB_INDIAN_RESERVES.7'
    assert feature['geometry'] is None
    assert feature['bounds'] is None
    assert [p['name'] for p in feature['properties']] == ['NAME', 'AREA']


def test_metadata_drops_an_id_the_warehouse_made_up(app):
    """A view without a key gets a fresh fid per request, which no tile can find."""
    fid = f'{OBJECT_NAME}.fid--3ca745fa_1a0c74abbe2_-7e3'
    get, _calls = _answers(_schema(), _with_feature(fid=fid), _style('NAME'))

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        assert BcgwService.metadata(OBJECT_NAME, CLICK)['id'] is None


def test_metadata_a_layer_with_no_wfs_is_nothing_rather_than_an_outage(app):
    """And it is remembered, so the next click asks the warehouse nothing."""
    get, calls = _answers(_exception_report())

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        assert BcgwService.metadata(OBJECT_NAME, CLICK) is None
        assert BcgwService.metadata(OBJECT_NAME, CLICK) is None

    assert len(calls) == 1


def test_metadata_will_not_splice_a_strange_geometry_column_into_cql(app):
    """The column comes from upstream, but it is still checked before use."""
    get, calls = _answers(_schema(geometry='SHAPE) OR (1=1'))

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        assert BcgwService.metadata(OBJECT_NAME, CLICK) is None

    assert len(calls) == 1


def test_metadata_an_unreadable_schema_is_unavailable(app):
    """A schema that cannot be read is the warehouse failing, worth a retry."""
    get, _calls = _answers('not json')

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        with pytest.raises(ServiceUnavailableError):
            BcgwService.metadata(OBJECT_NAME, CLICK)


def test_metadata_names_a_feature_the_way_the_layer_labels_it(app):
    """The heading comes from the style's own label, not a guess at a column."""
    get, _calls = _answers(_schema(), _with_feature(), _style('NAME'))

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        assert BcgwService.metadata(OBJECT_NAME, CLICK)['name'] == 'Musqueam 2'


def test_metadata_joins_a_label_built_from_several_columns(app):
    """A composed label reads as the map draws it, in the style's own order."""
    get, _calls = _answers(_schema(), _with_feature(), _style('NAME', 'AREA'))

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        assert BcgwService.metadata(OBJECT_NAME, CLICK)['name'] == 'Musqueam 2 190.5'


def test_metadata_leaves_a_feature_unnamed_when_the_style_labels_nothing(app):
    """The client puts the layer's own name in the heading instead."""
    get, _calls = _answers(_schema(), _with_feature(), _style())

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        assert BcgwService.metadata(OBJECT_NAME, CLICK)['name'] is None


def test_metadata_reads_the_style_once_per_layer(app):
    """A label does not move with the click, so it is read like the schema."""
    get, calls = _answers(_schema(), _with_feature(), _style('NAME'), _with_feature())

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        BcgwService.metadata(OBJECT_NAME, CLICK)
        BcgwService.metadata(OBJECT_NAME, CLICK)

    assert [call['request'] for call in calls].count('GetStyles') == 1


def test_metadata_survives_a_style_it_cannot_read(app):
    """An unnamed feature is a worse heading than a name, a better one than an error."""
    get, _calls = _answers(_schema(), _with_feature(), _exception_report())

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        assert BcgwService.metadata(OBJECT_NAME, CLICK)['name'] is None


def test_metadata_reads_the_style_again_after_a_timeout(app):
    """A timeout is not remembered as a style with no labels."""
    others, _calls = _answers(_schema(), _with_feature(), _with_feature())
    styles = iter([requests.Timeout('openmaps is slow'), _style('NAME')])

    def get(url, params=None, timeout=None, stream=None):
        if params.get('request') != 'GetStyles':
            return others(url, params, timeout, stream)
        answer = next(styles)
        if isinstance(answer, Exception):
            raise answer
        return _Response(answer)

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        assert BcgwService.metadata(OBJECT_NAME, CLICK)['name'] is None
        assert BcgwService.metadata(OBJECT_NAME, CLICK)['name'] == 'Musqueam 2'


def test_metadata_survives_a_style_too_big_to_carry(app):
    """Styles run to a quarter of a megabyte; one past the cap is not an outage."""
    get, _calls = _answers(
        _schema(), _with_feature(), 'x' * (BCGW_STYLE_BYTE_LIMIT + 1)
    )

    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        assert BcgwService.metadata(OBJECT_NAME, CLICK)['name'] is None


# Fanning one click out over many layers


OTHER_OBJECT_NAME = 'WHSE_FOREST_VEGETATION.VEG_COMP_LYR_R1_POLY'


def test_metadata_batch_answers_every_layer_in_the_order_asked(app):
    """Each layer carries its own outcome, and the order is the caller's."""
    with app.app_context(), patch.object(
        BcgwService, 'metadata', side_effect=[{'id': 'a'}, None]
    ):
        results = BcgwService.metadata_batch([OBJECT_NAME, OTHER_OBJECT_NAME], CLICK)

    assert [row['object_name'] for row in results] == [OBJECT_NAME, OTHER_OBJECT_NAME]
    assert [row['status'] for row in results] == ['found', 'empty']
    assert results[0]['feature'] == {'id': 'a'}


def test_metadata_batch_one_layer_failing_leaves_the_others_alone(app):
    """An unpublished table costs the user that row, not the whole click."""
    def answer(object_name, _bbox):
        if object_name == OTHER_OBJECT_NAME:
            raise ServiceUnavailableError('The warehouse did not answer.')
        return {'id': 'a'}

    with app.app_context(), patch.object(BcgwService, 'metadata', side_effect=answer):
        results = BcgwService.metadata_batch([OBJECT_NAME, OTHER_OBJECT_NAME], CLICK)

    assert [row['status'] for row in results] == ['found', 'error']
    assert results[1]['error'] == 'The warehouse did not answer.'
    assert results[1]['feature'] is None


def test_metadata_batch_asks_the_warehouse_nothing_once_abandoned(app):
    """A click the user has replaced stops before it reaches openmaps."""
    with app.app_context(), patch.object(BcgwService, 'metadata') as metadata:
        results = BcgwService.metadata_batch(
            [OBJECT_NAME, OTHER_OBJECT_NAME], CLICK, abandoned=lambda: True
        )

    metadata.assert_not_called()
    assert [row['status'] for row in results] == ['error', 'error']


def test_metadata_batch_abandons_only_what_has_not_started(app):
    """Layers already in flight finish; the queue behind them is what is dropped.

    The check is per layer, so a click abandoned partway through still reports
    the layers that had already run - it is the warehouse traffic being saved,
    not the answers.
    """
    started = []

    def abandoned():
        # Abandoned from the second layer on, as a newer click landing would.
        return len(started) >= 1

    def answer(object_name, _bbox):
        started.append(object_name)
        return {'id': object_name}

    with app.app_context(), patch.object(BcgwService, 'metadata', side_effect=answer):
        results = BcgwService.metadata_batch(
            [OBJECT_NAME, OTHER_OBJECT_NAME], CLICK, abandoned=abandoned
        )

    assert started == [OBJECT_NAME]
    assert [row['status'] for row in results] == ['found', 'error']


def test_metadata_batch_runs_its_layers_at_once(app):
    """Fifty layers is fifty waits; serially that is a click nobody waits out."""
    running = threading.Barrier(3, timeout=5)

    def answer(object_name, _bbox):
        # Every layer has to be in flight for this to get past the barrier, so
        # it times out rather than passing if the fan-out ever goes serial.
        running.wait()
        return {'id': object_name}

    names = [OBJECT_NAME, OTHER_OBJECT_NAME, 'WHSE_BASEMAPPING.THIRD_LAYER']
    with app.app_context(), patch.object(BcgwService, 'metadata', side_effect=answer):
        results = BcgwService.metadata_batch(names, CLICK)

    assert [row['status'] for row in results] == ['found'] * 3


def test_metadata_batch_gives_up_on_a_layer_that_runs_past_the_budget(app):
    """A row the user can retry beats one that never resolves."""
    def answer(object_name, _bbox):
        if object_name == OTHER_OBJECT_NAME:
            time.sleep(1)
        return {'id': object_name}

    with app.app_context(), \
            patch('map_api.services.bcgw_service.METADATA_BUDGET_SECONDS', 0.05), \
            patch.object(BcgwService, 'metadata', side_effect=answer):
        results = BcgwService.metadata_batch([OBJECT_NAME, OTHER_OBJECT_NAME], CLICK)

    assert [row['object_name'] for row in results] == [OBJECT_NAME, OTHER_OBJECT_NAME]
    assert results[1]['status'] == 'error'
    assert 'too long' in results[1]['error']


def test_metadata_batch_a_layer_failing_unexpectedly_is_still_one_row(app):
    """A bug reading one layer's answer costs that row, not the click.

    The warehouse is not the only thing that can go wrong for a layer - a body
    shaped in a way the reader did not expect raises out of `metadata` as
    something other than an outage, and without a catch-all that would come back
    out of the pool and 500 the whole click.
    """
    def answer(object_name, _bbox):
        if object_name == OTHER_OBJECT_NAME:
            raise TypeError("'NoneType' object is not subscriptable")
        return {'id': 'a'}

    with app.app_context(), patch.object(BcgwService, 'metadata', side_effect=answer):
        results = BcgwService.metadata_batch(
            [OBJECT_NAME, OTHER_OBJECT_NAME, 'WHSE_BASEMAPPING.THIRD_LAYER'], CLICK
        )

    assert [row['status'] for row in results] == ['found', 'error', 'found']
    assert results[1]['error'] == UNAVAILABLE_MESSAGE
    assert results[0]['feature'] == {'id': 'a'}


def _posted(*bodies):
    """Stub requests.post, one canned body per call, and record the forms sent."""
    forms = []

    def post(url, data=None, timeout=None, stream=None):  # pylint: disable=unused-argument
        forms.append(data or {})
        assert len(forms) <= len(bodies), f'unexpected call {len(forms)} to the warehouse'
        body = bodies[len(forms) - 1]
        return _Response(body if isinstance(body, str) else json.dumps(body))

    return post, forms


OUTLINE = 'POLYGON((-120.4 51.7, -119.8 51.7, -119.8 52.3, -120.4 51.7))'


def test_intersecting_posts_the_outline_and_asks_for_attributes_only(app):
    """Sends the outline as a POST and asks for attributes only."""
    post, forms = _posted({
        'numberMatched': 2,
        'features': [
            {'id': f'{OBJECT_NAME}.2694', 'properties': {'HERD_NAME': 'Wells Gray South'}},
            {'id': f'{OBJECT_NAME}.fid-1a2b', 'properties': {'HERD_NAME': 'Wells Gray North'}},
        ],
    })
    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.post', post), \
            patch.object(BcgwService, '_layer_schema', return_value=('GEOMETRY', ['HERD_NAME'])), \
            patch.object(BcgwService, '_label_columns', return_value=['HERD_NAME']):
        features, matched = BcgwService.intersecting(OBJECT_NAME, OUTLINE)

    [form] = forms
    assert form['cql_filter'] == f'INTERSECTS(GEOMETRY, SRID=4326;{OUTLINE})'
    assert form['propertyName'] == 'HERD_NAME'
    assert matched == 2
    assert features == [
        {
            'id': f'{OBJECT_NAME}.2694',
            'name': 'Wells Gray South',
            'properties': [{'name': 'HERD_NAME', 'value': 'Wells Gray South'}],
        },
        # A generated fid is not passed on.
        {
            'id': None,
            'name': 'Wells Gray North',
            'properties': [{'name': 'HERD_NAME', 'value': 'Wells Gray North'}],
        },
    ]


def test_intersecting_an_answer_past_the_cap_is_too_much_to_list(app):
    """An error, not a silently truncated list."""
    post, _ = _posted('x' * (BCGW_WHATS_HERE_BYTE_LIMIT + 1))
    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.post', post), \
            patch.object(BcgwService, '_layer_schema', return_value=('GEOMETRY', ['HERD_NAME'])):
        with pytest.raises(ServiceUnavailableError):
            BcgwService.intersecting(OBJECT_NAME, OUTLINE)


def test_intersecting_a_layer_with_no_schema_has_nothing(app):
    """An unpublished layer is empty."""
    with app.app_context(), patch.object(BcgwService, '_layer_schema', return_value=None):
        assert BcgwService.intersecting(OBJECT_NAME, OUTLINE) == ([], 0)


def test_intersecting_batch_keeps_each_layer_s_outcome(app):
    """One layer failing leaves the others."""
    def intersecting(object_name, _outline):
        if object_name == 'WHSE_TEST.BROKEN':
            raise ServiceUnavailableError(UNAVAILABLE_MESSAGE)
        return [{'id': None, 'name': 'x', 'properties': []}], 1

    with app.app_context(), patch.object(BcgwService, 'intersecting', side_effect=intersecting):
        results = BcgwService.intersecting_batch(['WHSE_TEST.BROKEN', OBJECT_NAME], OUTLINE)

    assert [(r['object_name'], r['status'], r['error']) for r in results] == [
        ('WHSE_TEST.BROKEN', 'error', UNAVAILABLE_MESSAGE),
        (OBJECT_NAME, 'found', None),
    ]


def test_feature_bounds_measure_the_one_feature(app):
    """Asked for by id."""
    get, calls = _answers({'features': [_polygon_feature([(-120, 51), (-119, 52), (-120, 52)])]})
    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        bounds = BcgwService.feature_bounds(OBJECT_NAME, f'{OBJECT_NAME}.7')

    assert calls[0]['featureID'] == f'{OBJECT_NAME}.7'
    assert bounds == [-120, 51, -119, 52]


def test_feature_bounds_of_a_feature_too_heavy_to_measure_are_unknown(app):
    """None, so the client highlights without framing."""
    get, _ = _answers('x' * (BCGW_BOUNDS_BYTE_LIMIT + 1))
    with app.app_context(), patch('map_api.services.bcgw_service.SESSION.get', get):
        assert BcgwService.feature_bounds(OBJECT_NAME, f'{OBJECT_NAME}.7') is None
