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
"""Tests for the hosted layer service, against real rows.

The endpoint tests stub this service out, so the SQL it writes is only ever run
here. PIP is read live, so its half is in test_live_layers.py.
"""
from sqlalchemy import text

from map_api.models.db import db
from map_api.services.local_layer_service import EAO_OBJECT_NAME, LOCAL_LAYERS, LocalLayerService


OBJECT_NAME = EAO_OBJECT_NAME


def record_load(status: str, loaded_date: str, digest: str = 'a', updated: str = None,
                object_name: str = OBJECT_NAME):
    """Write one row of the ingest's load history."""
    db.session.execute(
        text("""
            INSERT INTO cache.local_layer_loads
                (object_name, status, source_name, source_digest, loaded_date,
                 source_updated_date)
            VALUES (:object_name, :status, 'EAO_PROJECT_DATA.gpkg', :digest,
                    CAST(:loaded_date AS timestamp), CAST(:updated AS timestamp))
        """),
        {'object_name': object_name, 'status': status, 'digest': digest,
         'loaded_date': loaded_date, 'updated': updated},
    )
    db.session.commit()


def last_updated():
    """Return the date the panel shows for the EAO layer."""
    return LocalLayerService.last_updated(OBJECT_NAME)


def test_last_updated_is_the_source_date_not_the_load_date(app, session):
    """The extract's own date, not when the ingest ran."""
    record_load('loaded', '2026-10-05 09:00:00', updated='2026-09-29 15:37:46')

    assert last_updated().isoformat() == '2026-09-29T15:37:46'


def test_last_updated_follows_the_most_recent_load(app, session):
    """A newer delivery replaces the older one's date."""
    record_load('loaded', '2026-09-01 09:00:00', digest='a', updated='2026-08-30 12:00:00')
    record_load('loaded', '2026-10-05 09:00:00', digest='b', updated='2026-09-29 15:37:46')

    assert last_updated().date().isoformat() == '2026-09-29'


def test_last_updated_ignores_a_refused_delivery(app, session):
    """A refused extract was never served."""
    record_load('loaded', '2026-10-05 09:00:00', digest='a', updated='2026-09-29 15:37:46')
    record_load('refused', '2026-10-13 09:00:00', digest='b', updated='2026-10-12 08:00:00')

    assert last_updated().date().isoformat() == '2026-09-29'


def test_last_updated_is_taken_from_a_later_skip_of_the_same_bytes(app, session):
    """An older load is dated by the next unchanged run."""
    record_load('loaded', '2026-10-05 09:00:00', digest='a')
    record_load('skipped', '2026-10-06 09:00:00', digest='a', updated='2026-09-29 15:37:46')

    assert last_updated().date().isoformat() == '2026-09-29'


def test_last_updated_passes_over_an_undated_run_of_the_same_bytes(app, session):
    """A refused reload records no date, and the served file still has one."""
    record_load('loaded', '2026-10-05 09:00:00', digest='a', updated='2026-09-29 15:37:46')
    record_load('refused', '2026-10-06 09:00:00', digest='a')

    assert last_updated().date().isoformat() == '2026-09-29'


def test_last_updated_does_not_borrow_an_older_delivery_s_date(app, session):
    """Nothing rather than the previous extract's date."""
    record_load('loaded', '2026-09-01 09:00:00', digest='a', updated='2026-08-30 12:00:00')
    record_load('loaded', '2026-10-05 09:00:00', digest='b')

    assert last_updated() is None


def test_last_updated_ignores_another_layer_s_history(app, session):
    """Each layer is dated by its own loads."""
    record_load('loaded', '2026-10-05 09:00:00', updated='2026-09-29 15:37:46',
                object_name='WHSE_TEST.OTHER')

    assert last_updated() is None


def test_last_updated_is_none_for_a_layer_with_nothing_in_it(app, session):
    """Nothing loaded is no date, not today's."""
    assert last_updated() is None


def test_a_hosted_layer_serves_no_record(app, session):
    """Only a live layer has a record behind its features."""
    assert LocalLayerService.feature(LOCAL_LAYERS[OBJECT_NAME], 'A' * 32) is None
