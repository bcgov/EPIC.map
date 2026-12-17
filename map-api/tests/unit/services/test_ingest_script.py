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
"""Tests for the parts of the ingest script that decide, rather than do.

Both decisions are silent when they go wrong: whether a delivery is the one
already loaded, which makes most scheduled runs do nothing, and whether a
.lyrx that will not translate is a refusal or a crash. A crash exits 1 by
accident and writes no history row at all.

Loaded by path because the script is not importable: it lives in scripts/ and
puts src/ on sys.path itself. test_ingest_spec.py reads Dockerfile.ingest the
same way.
"""

import argparse
import importlib.util
import json
import re
import sqlite3
import sys
from contextlib import closing
from dataclasses import replace
from datetime import datetime
from pathlib import Path

import psycopg2
import pytest

from map_api.services.local_layer_service import LOCAL_LAYERS
from map_api.services.local_layer_service.ingest import LoadComparison
from map_api.services.local_layer_service.ingest_spec import EAO_PROJECT_DATA, PIP_CONSULTATION_AREAS


API_ROOT = Path(__file__).resolve().parents[3]
SCRIPT = API_ROOT / 'scripts' / 'ingest_local_layer.py'


def load_script():
    """Import the ingest script from its path, without running it."""
    spec = importlib.util.spec_from_file_location('ingest_local_layer', SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


ingest = load_script()


def write(directory: Path, name: str, content: str) -> Path:
    """Put one file in place and return its path."""
    path = directory / name
    path.write_text(content, encoding='utf-8')
    return path


# Shaped like the delivered one: a unique value renderer over one string
# field, one class, a solid stroke.
def geopackage(directory: Path, name: str, last_changes: dict, layers: dict = None) -> Path:
    """Write a minimal GeoPackage: gpkg_contents rows, plus a table per `layers` entry."""
    path = directory / name
    rows = {**{table: None for table in layers or {}}, **last_changes}
    with closing(sqlite3.connect(path)) as gpkg:
        gpkg.execute('CREATE TABLE gpkg_contents (table_name TEXT PRIMARY KEY, '
                     "data_type TEXT DEFAULT 'features', last_change TEXT)")
        gpkg.executemany('INSERT INTO gpkg_contents (table_name, last_change) VALUES (?, ?)',
                         rows.items())
        for table, columns in (layers or {}).items():
            gpkg.execute(f'CREATE TABLE "{table}" ({", ".join(columns)})')
        gpkg.commit()
    return path


def columns_read(spec) -> dict:
    """Each source layer's select columns, parsed one per line."""
    columns = {}
    for source in spec.sources:
        sql = (API_ROOT / 'scripts' / 'sql' / spec.sql_dir / source.select).read_text(encoding='utf-8')
        names = re.findall(r'^\s+([A-Za-z_]\w*)\s*(?:,|AS\b|$)', sql, re.MULTILINE)
        columns[source.name] = [one for one in names if one.upper() != 'NULL']
    return columns


# A select reading names longer than a shapefile keeps, as PIP's did before it
# was read live: the case the readability check was written for.
LONG_SELECT = 'SELECT Shape, CNSLTN_AREA_GUID, CNSLTN_AREA_NAME FROM FirstNationsOutlines'
LONG_COLUMNS = ['Shape', 'CNSLTN_AREA_GUID', 'CNSLTN_AREA_NAME']

# PIP's columns in the 09/11/2026 TSAT export, cut by its shapefile route.
TSAT_COLUMNS = [
    'OBJECTID', 'Shape', 'CNSLTN_ARE', 'CNSLTN_A_1', 'CNSLTN_A_2', 'ORGANIZATI',
    'ORGANIZA_1', 'CNSLTN_A_3', 'CNSLTN_A_4', 'CNSLTN_A_5', 'CNSLTN_A_6',
    'CNSLTN_A_7', 'CNSLTN_A_8', 'CONTACT_GU', 'CONTACT_UP', 'CONTACT_TY',
    'CONTACT_NA', 'CONTACT_TI', 'CONTACT_OR', 'CONTACT_AD', 'CONTACT_CI',
    'CONTACT_PR', 'CONTACT_PO', 'CONTACT_FA', 'CONTACT_PH', 'CONTACT_EM',
    'PUBLIC_CON', 'PRIVATE_CO', 'CONTACT_ME', 'CONTACT__1', 'FEATURE_CO',
    'FEATURE_AR', 'FEATURE_LE',
]


def lyrx_document(colour=(0, 0, 0), field='CNSLTN_AREA_NAME') -> dict:
    """Build the smallest .lyrx the translator accepts."""
    return {
        'layerDefinitions': [{
            'renderer': {
                'type': 'CIMUniqueValueRenderer',
                'fields': [field],
                'groups': [{
                    'classes': [{
                        'values': [{'fieldValues': ['Tsleil-Waututh Nation']}],
                        'symbol': {'symbol': {'symbolLayers': [{
                            'type': 'CIMSolidStroke',
                            'width': 3,
                            'color': {'type': 'CIMRGBColor',
                                      'values': [*colour, 100]},
                        }]}},
                    }],
                }],
            },
        }],
    }


class TestDigest:
    """What counts as the delivery already loaded."""

    def test_the_same_files_hash_the_same(self, tmp_path):
        """Otherwise every scheduled run would reload an unchanged delivery."""
        extract = write(tmp_path, 'PIP.gpkg', 'boundaries')
        lyrx = write(tmp_path, 'PIP.lyrx', 'symbology')

        assert ingest.digest([extract, lyrx]) == ingest.digest([extract, lyrx])

    def test_a_symbology_only_re_export_is_a_change(self, tmp_path):
        """A corrected colour table against the same geometry.

        Hashing the extract alone calls this unchanged, records 'skipped', and
        the new colours never reach the map.
        """
        extract = write(tmp_path, 'PIP.gpkg', 'boundaries')
        before = ingest.digest([extract, write(tmp_path, 'PIP.lyrx', 'old')])
        after = ingest.digest([extract, write(tmp_path, 'PIP.lyrx', 'new')])

        assert before != after

    def test_an_extract_only_re_export_is_a_change(self, tmp_path):
        """The other half: new boundaries under the same symbology."""
        lyrx = write(tmp_path, 'PIP.lyrx', 'symbology')
        before = ingest.digest([write(tmp_path, 'PIP.gpkg', 'old'), lyrx])
        after = ingest.digest([write(tmp_path, 'PIP.gpkg', 'new'), lyrx])

        assert before != after

    def test_dropping_the_lyrx_from_the_hash_is_a_different_answer(self, tmp_path):
        """Names and lengths are mixed in, so a file cannot be left out silently."""
        extract = write(tmp_path, 'PIP.gpkg', 'boundaries')
        lyrx = write(tmp_path, 'PIP.lyrx', 'symbology')

        assert ingest.digest([extract]) != ingest.digest([extract, lyrx])

    def test_a_rename_is_a_change(self, tmp_path):
        """The filename is part of the hash: two deliveries, not one republished."""
        first = write(tmp_path, 'PIP.gpkg', 'boundaries')
        second = write(tmp_path, 'PIP_CONSULTATION_AREAS.gpkg', 'boundaries')

        assert ingest.digest([first]) != ingest.digest([second])

    def test_an_owned_style_is_part_of_the_hash(self, tmp_path):
        """A layer whose symbology is ours has no file that changes with it."""
        extract = write(tmp_path, 'EAOProjectData.gpkg', 'footprints')
        before = ingest.digest([extract], 'style-one')
        after = ingest.digest([extract], 'style-two')

        assert before != after

    def test_a_delivered_style_hashes_as_it_did(self, tmp_path):
        """A digest already stored for PIP keeps its meaning past this change.

        Otherwise the deploy itself would reload a delivery nothing changed in.
        """
        extract = write(tmp_path, 'PIP.gpkg', 'boundaries')
        lyrx = write(tmp_path, 'PIP.lyrx', 'symbology')
        owned = ingest.owned_style_digest(PIP_CONSULTATION_AREAS)

        assert ingest.digest([extract, lyrx], owned) == ingest.digest([extract, lyrx])


class TestOwnedStyleDigest:
    """What the digest sees of a style that lives in the tree, not the delivery."""

    def test_a_delivered_style_contributes_nothing(self):
        """There is a .lyrx in the hash already; this is for layers without one."""
        assert ingest.owned_style_digest(PIP_CONSULTATION_AREAS) == ''

    def test_the_same_style_hashes_the_same(self):
        """Or every scheduled run would reload the 74MB extract over nothing."""
        once = ingest.owned_style_digest(EAO_PROJECT_DATA)

        assert ingest.owned_style_digest(EAO_PROJECT_DATA) == once

    def test_a_colour_changed_in_code_is_a_change(self, monkeypatch):
        """The case the digest could not see: eao_categories.py edited, no delivery."""
        before = ingest.owned_style_digest(EAO_PROJECT_DATA)
        recoloured = ingest.eao_style()
        recoloured['layers'][0]['paint'] = {'fill-color': '#000000',
                                            'fill-opacity': 1}
        monkeypatch.setattr(ingest, 'eao_style', lambda: recoloured)

        assert ingest.owned_style_digest(EAO_PROJECT_DATA) != before


class TestBuildStyle:
    """What a .lyrx the ingest cannot use is worth."""

    def test_a_translatable_lyrx_produces_a_style(self, tmp_path):
        """The baseline the refusals below are measured against."""
        path = write(tmp_path, 'PIP.lyrx', json.dumps(lyrx_document()))

        style, manifest = ingest.build_style(PIP_CONSULTATION_AREAS, path)

        assert manifest['field'] == 'cnsltn_area_name'
        assert manifest['classes'] == ['Tsleil-Waututh Nation']
        # The ingest fills the MVT layer name in from the serving registry, so
        # the tile SQL and the client cannot drift from it.
        assert style['layers'][0]['sourceLayer'] == 'pip_consultation_areas'

    def test_a_lyrx_that_is_not_json_is_refused(self, tmp_path):
        """A truncated download is a bad file, not a broken ingest."""
        path = write(tmp_path, 'PIP.lyrx', '{"layerDefinitions": [')

        with pytest.raises(ingest.RefusedError) as refusal:
            ingest.build_style(PIP_CONSULTATION_AREAS, path)

        assert 'PIP.lyrx' in str(refusal.value)

    def test_a_lyrx_with_no_layer_definitions_is_refused(self, tmp_path):
        """Valid JSON that carries no renderer is still the wrong file."""
        path = write(tmp_path, 'PIP.lyrx', json.dumps({'layerDefinitions': []}))

        with pytest.raises(ingest.RefusedError):
            ingest.build_style(PIP_CONSULTATION_AREAS, path)

    def test_an_untranslatable_renderer_is_refused(self, tmp_path):
        """The likely one: the renderer changes in ArcGIS and the export follows.

        A refusal, not an UnsupportedRendererError: otherwise the script exits
        1 on a traceback and records nothing.
        """
        document = lyrx_document()
        document['layerDefinitions'][0]['renderer']['type'] = 'CIMSimpleRenderer'
        path = write(tmp_path, 'PIP.lyrx', json.dumps(document))

        with pytest.raises(ingest.RefusedError) as refusal:
            ingest.build_style(PIP_CONSULTATION_AREAS, path)

        assert 'cannot be translated' in str(refusal.value)

    def test_being_invoked_without_a_lyrx_is_not_a_refusal(self):
        """Nothing arrived to judge, so the thing to look at is the invocation."""
        with pytest.raises(ingest.CannotRunError):
            ingest.build_style(PIP_CONSULTATION_AREAS, None)


# A stand-in for the database, built to the statements load() and main() issue,
# recording what was asked so a test can assert on the history row a refusal or
# a failure leaves behind.


class StageCalledError(Exception):
    """Raised instead of running ogr2ogr.

    Lets a test say whether a delivery was loaded without a GeoPackage, a GDAL
    or a staging table: the skip decision is upstream of all three.
    """


class FakeCursor:
    """The cursor protocol load() uses: a context manager, execute, fetch."""

    def __init__(self, connection):
        """Hold the connection, which is where the scripted answers live."""
        self.connection = connection

    def __enter__(self):
        """Usable as `with connection.cursor() as cursor`."""
        return self

    def __exit__(self, *exc_info):
        """Never swallow an exception."""
        return False

    def execute(self, sql, params=None):
        """Record the statement and let the connection script the answer."""
        self.connection.run(sql, params)

    def fetchone(self):
        """Return the row the last statement was scripted to answer with."""
        return self.connection.row

    def fetchall(self):
        """Return the rows the last statement was scripted to answer with."""
        return self.connection.rows


class FakeConnection:
    """A database that answers the ingest's statements from a script.

    `previous` is the load-history row for this layer, or None. `fail_on` names
    a fragment of SQL that raises `error` instead of answering.

    `dies` makes that failure the connection's last act, as a dropped
    connection is: every later call, rollback included, raises InterfaceError.
    Without it the cleanup path reads as working when it does not.

    `stored` is how many rows the layer is serving, which an unchanged delivery
    is skipped on as well as on the digest. `style_stored` is the same for a
    live layer, whose only stored thing is its style.
    """

    def __init__(self, previous=None, fail_on=None, error=None,
                 existing=(0, 0), dies=False, stored=298, style_stored=True):
        """Script the answers, and start with an empty history."""
        self.stored = stored
        self.style_stored = style_stored
        self.previous = previous
        self.fail_on = fail_on
        self.error = error
        self.existing = existing
        self.dies = dies
        self.dead = False
        # Every row written to cache.local_layer_loads, as the params tuple.
        self.history = []
        self.statements = []
        self.row = None
        self.rows = []
        self.closed = False
        self.autocommit = True

    def cursor(self):
        """Hand out a fresh cursor, as psycopg2 does."""
        return FakeCursor(self)

    def _alive(self):
        """Refuse everything once the connection has gone, as psycopg2 does."""
        if self.dead:
            raise psycopg2.InterfaceError('connection already closed')

    def run(self, sql, params=None):
        """Answer one statement, or raise where the test asked for a failure."""
        self._alive()
        flat = ' '.join(str(sql).split())
        self.statements.append(flat)

        if self.fail_on and self.fail_on in flat:
            self.dead = self.dies
            raise self.error

        self.row, self.rows = None, []
        if 'pg_try_advisory_lock' in flat:
            self.row = (True,)
        elif 'FROM cache.local_layer_loads' in flat:
            self.row = self.previous
        elif 'INSERT INTO cache.local_layer_loads' in flat:
            self.history.append(params)
        elif 'count(DISTINCT key)' in flat:
            self.row = (1, 100)
        elif 'count(*), coalesce' in flat:
            self.row = self.existing
        elif flat.startswith('SELECT count(*) FROM cache.') and flat.endswith('_src'):
            self.row = (1,)
        elif flat.startswith('SELECT count(*) FROM cache.'):
            # The served table, which the skip check reads.
            self.row = (self.stored,)
        elif 'FROM cache.local_layer_styles' in flat:
            self.row = (1,) if self.style_stored else None

    def rollback(self):
        """Record the rollback, which record() depends on being able to do."""
        self._alive()
        self.statements.append('ROLLBACK')

    def commit(self):
        """Record the commit, so a test can tell a load from a rollback."""
        self._alive()
        self.statements.append('COMMIT')

    def close(self):
        """Record the close, so a test can assert the connection was let go."""
        self.closed = True

    @property
    def statuses(self):
        """The status of every history row, in the order they were written."""
        return [row[1] for row in self.history]

    def notes(self, index=0):
        """Decode the notes blob of one history row."""
        return json.loads(self.history[index][10])


TARGET = ingest.PgTarget(host='localhost', port=5432, user='map',
                         password='map', dbname='map-db')


def make_args(**overrides):
    """Build the argparse namespace load() reads, with the defaults it sees."""
    args = {
        'layer': 'pip', 'source': None, 'from_s3': False, 'lyrx': None,
        'gdal': 'auto', 'keep_download': False, 'database_url': None,
        'dry_run': False, 'allow_shrink': False, 'force': False,
        'min_ratio': ingest.DEFAULT_MIN_RATIO,
    }
    args.update(overrides)
    return argparse.Namespace(**args)


def lyrx_file(directory, document=None):
    """Write PIP's delivery, which is its .lyrx alone, and return it."""
    return write(directory, 'PIP.lyrx', json.dumps(lyrx_document() if document is None else document))


def eao_extract(directory, name='EAOProjectData.gpkg'):
    """Write a stand-in for the EAO GeoPackage, read only by hashing."""
    return write(directory, name, 'footprints')


def no_staging(monkeypatch):
    """Make reaching ogr2ogr an observable event rather than a subprocess."""
    def refuse_to_stage(*_args, **_kwargs):
        raise StageCalledError()
    monkeypatch.setattr(ingest, 'stage', refuse_to_stage)


class TestLoadSkipsAnUnchangedDelivery:
    """The decision that makes most scheduled runs do nothing.

    Through load(), not digest() alone: the bug was in the call site, which a
    test hashing its own list cannot see.
    """

    def test_an_unchanged_lyrx_is_skipped(self, tmp_path):
        """The same bytes of PIP's only delivery, its colours, are nothing to do."""
        lyrx = lyrx_file(tmp_path)
        connection = FakeConnection(previous=('loaded', ingest.digest([lyrx]), None, 1))

        code = ingest.load(make_args(), PIP_CONSULTATION_AREAS, [], lyrx, connection, TARGET)

        assert code == ingest.EXIT_OK
        assert connection.statuses == ['skipped']
        assert not [one for one in connection.statements if 'INSERT INTO cache.local_layer_styles' in one]

    def test_an_unchanged_lyrx_is_loaded_when_its_style_is_gone(self, tmp_path):
        """The digest lives apart from the style row, so it can outlive it."""
        lyrx = lyrx_file(tmp_path)
        connection = FakeConnection(previous=('loaded', ingest.digest([lyrx]), None, 1),
                                    style_stored=False)

        code = ingest.load(make_args(), PIP_CONSULTATION_AREAS, [], lyrx, connection, TARGET)

        assert code == ingest.EXIT_OK
        assert connection.statuses == ['loaded']

    def test_a_changed_lyrx_is_stored(self, tmp_path):
        """Translated, written and committed, with how many classes it held."""
        lyrx = lyrx_file(tmp_path)
        connection = FakeConnection(previous=('loaded', 'an older digest', None, 1))

        code = ingest.load(make_args(), PIP_CONSULTATION_AREAS, [], lyrx, connection, TARGET)

        assert code == ingest.EXIT_OK
        assert connection.statuses == ['loaded']
        assert connection.notes() == {'classes': 1}
        written = [one for one in connection.statements if 'INSERT INTO cache.local_layer_styles' in one]
        assert len(written) == 1
        assert connection.statements.index(written[0]) < connection.statements.index('COMMIT')

    def test_force_reloads_an_unchanged_lyrx(self, tmp_path):
        """--force is what gets past the skip when somebody needs it to."""
        lyrx = lyrx_file(tmp_path)
        connection = FakeConnection(previous=('loaded', ingest.digest([lyrx]), None, 1))

        ingest.load(make_args(force=True), PIP_CONSULTATION_AREAS, [], lyrx, connection, TARGET)

        assert connection.statuses == ['loaded']

    def test_a_dry_run_stores_nothing(self, tmp_path):
        """It translates, to say whether it would, and writes nothing at all."""
        lyrx = lyrx_file(tmp_path)
        connection = FakeConnection(previous=None)

        code = ingest.load(make_args(dry_run=True), PIP_CONSULTATION_AREAS, [], lyrx, connection, TARGET)

        assert code == ingest.EXIT_OK
        assert connection.statuses == []
        assert 'COMMIT' not in connection.statements

    def test_a_live_layer_without_its_lyrx_cannot_run(self, tmp_path):
        """No file is a usage error, not a refusal."""
        with pytest.raises(ingest.CannotRunError, match='--lyrx'):
            ingest.load(make_args(), PIP_CONSULTATION_AREAS, [], None, FakeConnection(), TARGET)

    def test_an_unchanged_delivery_is_loaded_when_the_table_is_empty(
            self, tmp_path, monkeypatch):
        """The digest lives apart from the rows, so it can outlive them.

        A downgrade drops the layer's table and leaves the load history, and
        the cache schema exists to be rebuilt - so skipping on the digest alone
        left the table empty for as long as the delivery stayed the same.
        Reaching ogr2ogr is the assertion.
        """
        extract = eao_extract(tmp_path)
        stored = ingest.digest([extract], ingest.owned_style_digest(EAO_PROJECT_DATA))
        connection = FakeConnection(previous=('loaded', stored, None, 1), stored=0)
        no_staging(monkeypatch)

        with pytest.raises(StageCalledError):
            ingest.load(make_args(layer='eao'), EAO_PROJECT_DATA,
                        [extract], None, connection, TARGET)

        assert connection.statuses == []

    def test_force_loads_a_delivery_that_has_not_changed(self, tmp_path, monkeypatch):
        """--force is what gets past the skip when somebody needs it to."""
        extract = eao_extract(tmp_path)
        stored = ingest.digest([extract], ingest.owned_style_digest(EAO_PROJECT_DATA))
        connection = FakeConnection(previous=('loaded', stored, None, 1))
        no_staging(monkeypatch)

        with pytest.raises(StageCalledError):
            ingest.load(make_args(layer='eao', force=True), EAO_PROJECT_DATA,
                        [extract], None, connection, TARGET)

    def test_an_unchanged_eao_delivery_is_still_skipped(self, tmp_path, monkeypatch):
        """The style hashing in must not make every morning a reload."""
        extract = eao_extract(tmp_path)
        stored = ingest.digest([extract],
                               ingest.owned_style_digest(EAO_PROJECT_DATA))
        connection = FakeConnection(previous=('loaded', stored, None, 1))
        no_staging(monkeypatch)

        code = ingest.load(make_args(layer='eao'), EAO_PROJECT_DATA,
                           [extract], None, connection, TARGET)

        assert code == ingest.EXIT_OK
        assert connection.statuses == ['skipped']

    def test_a_style_changed_in_code_is_loaded(self, tmp_path, monkeypatch):
        """The delivery is byte-for-byte the one loaded; the symbology is not.

        Skipping here leaves the style in cache.local_layer_styles stale until
        EAO sends a new file. Reaching ogr2ogr is the assertion.
        """
        extract = eao_extract(tmp_path)
        stored = ingest.digest([extract],
                               ingest.owned_style_digest(EAO_PROJECT_DATA))
        connection = FakeConnection(previous=('loaded', stored, None, 1))
        no_staging(monkeypatch)

        recoloured = ingest.eao_style()
        recoloured['layers'][0]['paint'] = {'fill-color': '#000000',
                                            'fill-opacity': 1}
        monkeypatch.setattr(ingest, 'eao_style', lambda: recoloured)

        with pytest.raises(StageCalledError):
            ingest.load(make_args(layer='eao'), EAO_PROJECT_DATA,
                        [extract], None, connection, TARGET)

        assert connection.statuses == []


class TestSourceUpdated:
    """The delivery's own date for a hosted layer."""

    def test_the_layer_s_last_change_is_read_as_utc(self, tmp_path):
        """A GeoPackage dates each layer in UTC."""
        extract = geopackage(tmp_path, 'EAO.gpkg', {'EAOPoly': '2026-09-29T15:37:46.353Z'})

        updated = ingest.source_updated(EAO_PROJECT_DATA, [extract])

        assert updated == datetime(2026, 9, 29, 15, 37, 46, 353000)

    def test_an_offset_is_converted_to_utc(self, tmp_path):
        """The spec says UTC, but an exporter may write an offset."""
        extract = geopackage(tmp_path, 'EAO.gpkg', {'EAOPoly': '2026-09-29T08:37:46-07:00'})

        updated = ingest.source_updated(EAO_PROJECT_DATA, [extract])

        assert updated == datetime(2026, 9, 29, 15, 37, 46)

    def test_only_the_layers_the_spec_reads_count(self, tmp_path):
        """Another layer in the file is not loaded, so it does not date the delivery."""
        extract = geopackage(tmp_path, 'EAO.gpkg', {
            'EAOPoly': '2026-09-23T20:29:11.796Z',
            'EAOLabels': '2026-09-23T20:30:02.511Z',
        })

        updated = ingest.source_updated(EAO_PROJECT_DATA, [extract])

        assert updated == datetime(2026, 9, 23, 20, 29, 11, 796000)

    def test_several_layers_are_dated_by_the_latest(self, tmp_path):
        """The EAO delivery is three layers in one file."""
        extract = geopackage(tmp_path, 'EAO.gpkg', {
            'EAOPoly': '2026-10-16T18:00:00Z',
            'EAOLine': '2026-10-16T18:05:00Z',
            'EAOPoint': '2026-10-16T17:55:00Z',
        })

        updated = ingest.source_updated(EAO_PROJECT_DATA, [extract])

        assert updated == datetime(2026, 10, 16, 18, 5)

    @pytest.mark.parametrize('last_changes', [{}, {'EAOPoly': None}, {'EAOPoly': 'yesterday'}])
    def test_a_missing_date_is_none(self, tmp_path, last_changes):
        """No row, no value or one that will not parse."""
        extract = geopackage(tmp_path, 'EAO.gpkg', last_changes)

        assert ingest.source_updated(EAO_PROJECT_DATA, [extract]) is None

    def test_a_file_that_is_not_a_geopackage_is_none(self, tmp_path):
        """Never a reason to stop a load."""
        extract = eao_extract(tmp_path, 'EAO.gpkg')

        assert ingest.source_updated(EAO_PROJECT_DATA, [extract]) is None

    def test_a_skipped_run_records_the_date(self, tmp_path, monkeypatch):
        """So older loads get a date."""
        extract = geopackage(tmp_path, 'EAO.gpkg', {'EAOPoly': '2026-09-29T15:37:46Z'})
        stored = ingest.digest([extract], ingest.owned_style_digest(EAO_PROJECT_DATA))
        connection = FakeConnection(previous=('loaded', stored, None, 1))
        no_staging(monkeypatch)

        ingest.load(make_args(layer='eao'), EAO_PROJECT_DATA,
                    [extract], None, connection, TARGET)

        assert connection.statuses == ['skipped']
        assert connection.history[0][11] == datetime(2026, 9, 29, 15, 37, 46)

    def test_a_loaded_run_records_the_date(self, tmp_path, monkeypatch):
        """How a new delivery gets its date."""
        extract = geopackage(tmp_path, 'EAO.gpkg', {'EAOPoly': '2026-09-29T15:37:46Z'},
                             columns_read(EAO_PROJECT_DATA))
        connection = FakeConnection(previous=None)
        monkeypatch.setattr(ingest, 'stage', lambda *a, **k: 0.0)
        # Tested in test_ingest_history_sql.py, against a real database.
        monkeypatch.setattr(ingest, 'write_feature_history',
                            lambda *a, **k: {'added': 0, 'removed': 0, 'changed': 0})

        code = ingest.load(make_args(layer='eao'), EAO_PROJECT_DATA,
                           [extract], None, connection, TARGET)

        assert code == ingest.EXIT_OK
        assert connection.statuses == ['loaded']
        assert connection.history[0][11] == datetime(2026, 9, 29, 15, 37, 46)


def unreadable(path: Path, layer: str, select: str = LONG_SELECT):
    """Ask why `select` cannot read `layer` in this file, as check_readable does."""
    with closing(sqlite3.connect(f'{path.resolve().as_uri()}?mode=ro', uri=True)) as gpkg:
        return ingest._unreadable(gpkg, path.name, layer, select)  # pylint: disable=protected-access


class TestCheckReadable:
    """A wrongly exported GeoPackage is the export's fault, not ours."""

    @pytest.mark.parametrize('spec', [EAO_PROJECT_DATA], ids=lambda s: s.sql_dir)
    def test_a_readable_delivery_passes(self, tmp_path, spec):
        """Every select compiles against the layers it names."""
        extract = geopackage(tmp_path, 'x.gpkg', {}, columns_read(spec))

        ingest.check_readable(spec, [extract])

    def test_the_tsat_export_is_refused_with_its_cause(self, tmp_path):
        """Wrong layer name and cut columns, in one reason."""
        extract = geopackage(tmp_path, 'CAD09112026.gpkg', {},
                             {'WHSE_ADMIN_BOUNDARIES': TSAT_COLUMNS})

        reason = unreadable(extract, 'FirstNationsOutlines')

        assert 'has no layer FirstNationsOutlines, only WHSE_ADMIN_BOUNDARIES.' in reason
        assert 'cut to 10 characters (CNSLTN_ARE for CNSLTN_AREA_GUID)' in reason
        assert reason.endswith('straight to a GeoPackage, with the layer named FirstNationsOutlines.')

    def test_a_shapefile_export_under_the_right_name_is_refused(self, tmp_path):
        """Renaming the layer alone is not enough."""
        extract = geopackage(tmp_path, 'PIP.gpkg', {}, {'FirstNationsOutlines': TSAT_COLUMNS})

        reason = unreadable(extract, 'FirstNationsOutlines')

        assert 'FirstNationsOutlines has its column names cut to 10 characters' in reason
        assert reason.endswith('Re-export it straight to a GeoPackage.')

    def test_a_layer_under_another_name_only_needs_renaming(self, tmp_path):
        """Its columns would do, so the shapefile is not blamed."""
        extract = geopackage(tmp_path, 'PIP.gpkg', {}, {'WHSE_ADMIN_BOUNDARIES': LONG_COLUMNS})

        reason = unreadable(extract, 'FirstNationsOutlines')

        assert reason.endswith('Re-export it with the layer named FirstNationsOutlines.')
        assert 'shapefile' not in reason

    def test_a_renamed_column_lists_what_the_layer_has(self, tmp_path):
        """A further GlobalID rename, which should fail."""
        layers = columns_read(EAO_PROJECT_DATA)
        layers['EAOLine'] = ['GlobalID_2' if one == 'GlobalID_1' else one for one in layers['EAOLine']]
        extract = geopackage(tmp_path, 'EAO.gpkg', {}, layers)

        with pytest.raises(ingest.RefusedError) as refused:
            ingest.check_readable(EAO_PROJECT_DATA, [extract])

        reason, = refused.value.reasons
        assert 'EAOLine has no column GlobalID_1; its columns are' in reason
        assert 'GlobalID_2' in reason

    def test_a_long_column_renamed_outright_is_not_blamed_on_a_shapefile(self, tmp_path):
        """No cut name stands in for it."""
        columns = ['AREA_NAME' if one == 'CNSLTN_AREA_NAME' else one for one in LONG_COLUMNS]
        extract = geopackage(tmp_path, 'PIP.gpkg', {}, {'FirstNationsOutlines': columns})

        reason = unreadable(extract, 'FirstNationsOutlines')

        assert 'FirstNationsOutlines has no column CNSLTN_AREA_NAME; its columns are' in reason
        assert 'shapefile' not in reason

    def test_every_layer_the_file_holds_is_named(self, tmp_path):
        """The wrong delivery altogether."""
        extract = geopackage(tmp_path, 'PIP.gpkg', {},
                             {'FirstNationsOutlines': LONG_COLUMNS, 'FirstNationsLabels': LONG_COLUMNS})

        with pytest.raises(ingest.RefusedError) as refused:
            ingest.check_readable(EAO_PROJECT_DATA, [extract])

        assert 'has no layer EAOPoly, only FirstNationsLabels, FirstNationsOutlines.' in refused.value.reasons[0]

    def test_a_file_with_no_feature_layers_says_so(self, tmp_path):
        """An empty GeoPackage, not one under the wrong name."""
        extract = geopackage(tmp_path, 'EAO.gpkg', {})

        with pytest.raises(ingest.RefusedError) as refused:
            ingest.check_readable(EAO_PROJECT_DATA, [extract])

        assert refused.value.reasons[0] == 'EAO.gpkg has no feature layers; it should hold EAOPoly.'

    def test_a_file_that_is_not_a_geopackage_is_left_to_ogr2ogr(self, tmp_path):
        """Only the two errors an export causes are judged here."""
        extract = eao_extract(tmp_path, 'EAO.gpkg')

        ingest.check_readable(EAO_PROJECT_DATA, [extract])

    def test_another_sqlite_error_is_left_to_ogr2ogr(self, tmp_path, monkeypatch):
        """A function only GDAL's SQLite has is not the export's fault."""
        extract = geopackage(tmp_path, 'EAO.gpkg', {}, columns_read(EAO_PROJECT_DATA))
        sql_dir = tmp_path / EAO_PROJECT_DATA.sql_dir
        sql_dir.mkdir()
        for source in EAO_PROJECT_DATA.sources:
            write(sql_dir, source.select, f'SELECT ST_Multi(Shape) AS Shape FROM {source.name}')
        monkeypatch.setattr(ingest, 'SQL_ROOT', tmp_path)

        ingest.check_readable(EAO_PROJECT_DATA, [extract])

    def test_the_refusal_is_recorded_before_staging(self, tmp_path, monkeypatch):
        """Exit 1 and a 'refused' row, where ogr2ogr would have exited 2."""
        extract = geopackage(tmp_path, 'EAO.gpkg', {}, {'WHSE_EAO': columns_read(EAO_PROJECT_DATA)['EAOPoly']})
        connection = FakeConnection(previous=None)
        no_staging(monkeypatch)

        code = ingest.load(make_args(layer='eao'), EAO_PROJECT_DATA,
                           [extract], None, connection, TARGET)

        assert code == ingest.EXIT_REFUSED
        assert connection.statuses == ['refused']
        assert 'WHSE_EAO' in connection.notes()['refusals'][0]


class TestLoadRefusesABadStyle:
    """An untranslatable .lyrx has to leave the trace every refusal leaves."""

    def test_an_untranslatable_lyrx_is_recorded_as_a_refusal(self, tmp_path):
        """Exit 1, a 'refused' row, and the reason in it - not a traceback.

        The wiring from load() through refuse(), which was the untested half.
        """
        document = lyrx_document()
        document['layerDefinitions'][0]['renderer']['type'] = 'CIMSimpleRenderer'
        connection = FakeConnection(previous=None)

        code = ingest.load(make_args(), PIP_CONSULTATION_AREAS,
                           [], lyrx_file(tmp_path, document), connection, TARGET)

        assert code == ingest.EXIT_REFUSED
        assert connection.statuses == ['refused']
        assert 'cannot be translated' in connection.notes()['refusals'][0]

    def test_the_stored_style_stands_after_a_refusal(self, tmp_path):
        """Nothing is written over it."""
        connection = FakeConnection(previous=None)

        ingest.load(make_args(), PIP_CONSULTATION_AREAS,
                    [], lyrx_file(tmp_path, {'layerDefinitions': []}), connection, TARGET)

        assert not [one for one in connection.statements if 'INSERT INTO cache.local_layer_styles' in one]
        assert connection.notes()['refusals'] == ['PIP.lyrx carries no layer definitions']

    @pytest.mark.parametrize('field', ['CNSLTN_AREA_LABEL', 'CNSLTN_A_1'])
    def test_a_lyrx_keyed_on_a_field_the_tiles_lack_is_refused(self, tmp_path, field):
        """A renamed or shapefile-cut field would draw every area in the default colour."""
        connection = FakeConnection(previous=None)

        code = ingest.load(make_args(), PIP_CONSULTATION_AREAS,
                           [], lyrx_file(tmp_path, lyrx_document(field=field)), connection, TARGET)

        assert code == ingest.EXIT_REFUSED
        assert connection.statuses == ['refused']
        assert f'colours by {field.lower()}, which the tiles do not carry' in connection.notes()['refusals'][0]
        assert not [one for one in connection.statements if 'INSERT INTO cache.local_layer_styles' in one]


class TestMainForALiveLayer:
    """PIP's job loads its .lyrx alone: no extract, no staging table."""

    def run_main(self, monkeypatch, connection, *argv):
        """Drive main() against a scripted database."""
        monkeypatch.setattr(sys, 'argv', [
            'ingest_local_layer.py', '--layer', 'pip', *argv,
            '--database-url', 'postgresql://map:map@localhost:5432/map-db',
        ])
        monkeypatch.setattr(ingest, 'connect', lambda target: connection)
        return ingest.main()

    def test_a_lyrx_alone_is_loaded(self, monkeypatch, tmp_path):
        """And no staging table is dropped, there being none."""
        connection = FakeConnection(previous=None)

        code = self.run_main(monkeypatch, connection, '--lyrx', str(lyrx_file(tmp_path)))

        assert code == ingest.EXIT_OK
        assert connection.statuses == ['loaded']
        assert not [one for one in connection.statements if 'DROP TABLE' in one]
        assert connection.closed

    def test_a_source_is_refused(self, monkeypatch, tmp_path, capsys):
        """A GeoPackage for a live layer would be loaded into nothing."""
        connection = FakeConnection(previous=None)

        code = self.run_main(monkeypatch, connection, '--source', str(eao_extract(tmp_path)),
                             '--lyrx', str(lyrx_file(tmp_path)))

        assert code == ingest.EXIT_FAILED
        assert 'takes no --source' in capsys.readouterr().err
        assert connection.statements == []

    def test_a_failure_is_recorded_under_the_lyrx_s_name(self, monkeypatch, tmp_path):
        """source_name is NOT NULL, and the file is what was asked for."""
        connection = FakeConnection(
            previous=None, fail_on='INSERT INTO cache.local_layer_styles',
            error=psycopg2.OperationalError('server closed the connection'))

        code = self.run_main(monkeypatch, connection, '--lyrx', str(lyrx_file(tmp_path)))

        assert code == ingest.EXIT_FAILED
        assert connection.statuses == ['failed']
        assert connection.history[0][2] == 'PIP.lyrx'


class TestMainOnADatabaseError:
    """What an unexpected database error mid-load is worth.

    The structural checks raise deliberately and come back as refusals.
    Anything else is the ingest breaking, and the codes differ: 1 sends a
    person to the file, 2 sends them to us.
    """

    def run_main(self, monkeypatch, tmp_path, connection):
        """Drive main() against a scripted database, without touching one."""
        monkeypatch.setattr(sys, 'argv', [
            'ingest_local_layer.py', '--layer', 'eao',
            '--source', str(eao_extract(tmp_path)),
            '--database-url', 'postgresql://map:map@localhost:5432/map-db',
        ])
        monkeypatch.setattr(ingest, 'connect', lambda target: connection)
        monkeypatch.setattr(ingest, 'stage', lambda *a, **k: 0.0)
        return ingest.main()

    def test_a_transform_error_is_a_failure_with_a_history_row(self, monkeypatch, tmp_path):
        """Exit 2 and a 'failed' row, where this was a bare traceback.

        A name longer than its varchar(100) passes validate.sql, then raises in
        transform.sql. Nothing judged the extract, so it is not a refusal.
        """
        connection = FakeConnection(
            previous=None,
            fail_on='DELETE FROM cache.eao_project_data',
            error=psycopg2.errors.StringDataRightTruncation(  # pylint: disable=no-member
                'value too long for type character varying(100)'),
        )

        code = self.run_main(monkeypatch, tmp_path, connection)

        assert code == ingest.EXIT_FAILED
        assert connection.statuses == ['failed']
        assert 'too long' in connection.notes()['error']

    def test_a_missing_staging_table_is_a_failure_not_a_refusal(self, monkeypatch, tmp_path):
        """The other shape: the checks cannot run at all.

        validate() converts only a deliberate RAISE, so an UndefinedTable from
        the same statement is a system fault.
        """
        connection = FakeConnection(
            previous=None,
            fail_on='the extract staged no rows at all',
            error=psycopg2.errors.UndefinedTable(  # pylint: disable=no-member
                'relation "cache.eao_project_data_src" does not exist'),
        )

        code = self.run_main(monkeypatch, tmp_path, connection)

        assert code == ingest.EXIT_FAILED
        assert connection.statuses == ['failed']

    def test_a_dropped_connection_still_ends_in_a_failure(self, monkeypatch, tmp_path):
        """The case main()'s handler claims, now actually true.

        A dead connection cannot be rolled back, so the cleanup in `finally`
        raises - and that discards the exit code the handler chose, turning a
        correctly identified failure into a traceback and exit 1.
        """
        connection = FakeConnection(
            previous=None,
            fail_on='DELETE FROM cache.eao_project_data',
            error=psycopg2.OperationalError(
                'server closed the connection unexpectedly'),
            dies=True,
        )

        code = self.run_main(monkeypatch, tmp_path, connection)

        assert code == ingest.EXIT_FAILED
        # No history row: the connection that would have carried it is gone.
        # The failed Job is the record, which the module docstring allows for.
        assert connection.statuses == []
        assert connection.closed

    def test_giving_up_on_the_cleanup_is_said_out_loud(
            self, monkeypatch, tmp_path, capsys):
        """Swallowed so it cannot replace the exit code, but not in silence."""
        connection = FakeConnection(
            previous=None,
            fail_on='DELETE FROM cache.eao_project_data',
            error=psycopg2.OperationalError('server closed the connection'),
            dies=True,
        )

        self.run_main(monkeypatch, tmp_path, connection)
        errors = capsys.readouterr().err

        assert 'could not run: server closed the connection' in errors
        assert 'could not record the failure either' in errors
        assert 'could not clear the staging table away' in errors

    def test_the_connection_is_closed_on_a_database_error(self, monkeypatch, tmp_path):
        """Whatever happened, the load does not leave a connection behind."""
        connection = FakeConnection(
            previous=None,
            fail_on='DELETE FROM cache.eao_project_data',
            error=psycopg2.errors.StringDataRightTruncation('too long'),  # pylint: disable=no-member
        )

        self.run_main(monkeypatch, tmp_path, connection)

        assert connection.closed


class TestDescribeDbError:
    """The one line a Job log gets instead of psycopg2's several."""

    def test_a_plain_error_is_its_own_message(self):
        """Nothing to add where there is no diagnostic to read."""
        error = psycopg2.errors.UndefinedTable('relation "x" does not exist')  # pylint: disable=no-member

        assert ingest.describe_db_error(error) == 'relation "x" does not exist'

    def test_a_sqlstate_is_named_where_there_is_one(self):
        """The code is what identifies the fault across wordings and locales."""
        class WithCodeError(Exception):
            """Carry a pgcode, as a real error does."""

            pgcode = '22001'

        assert '(SQLSTATE 22001)' in ingest.describe_db_error(WithCodeError('too long'))


class TestTargetFromUrl:
    """Reading a connection target out of a URL, without leaking it.

    These messages go to stderr and into the load history, which on a deployed
    run is a Job log readable by a wider group than can read the secret.
    """

    def test_a_url_is_read_into_its_parts(self):
        """The ordinary case, percent-decoded as db_uri() encoded it."""
        target = ingest.target_from_url(
            'postgresql://map%40user:pa%40ss@db.example.invalid:5433/map-db')

        assert target.host == 'db.example.invalid'
        assert target.port == 5433
        assert target.user == 'map@user'
        assert target.password == 'pa@ss'
        assert target.dbname == 'map-db'

    def test_a_missing_port_is_the_postgres_default(self):
        """Nothing in the URL means 5432, not an error."""
        assert ingest.target_from_url(
            'postgresql://map:map@localhost/map-db').port == 5432

    # Two halves, so a message can be checked for either: an earlier version
    # looked only for the whole 'ab/cd' and passed a message leaking the 'ab',
    # urllib naming everything before the / as the port.
    SECRET_HEAD = 'PROBEHEAD'
    SECRET_TAIL = 'PROBETAIL'

    @pytest.mark.parametrize('separator', ['/', '#', '?', '@', ':'])
    def test_no_failure_message_carries_any_part_of_the_password(self, separator):
        """Not the whole password, and not the half urllib reads as a port."""
        password = f'{self.SECRET_HEAD}{separator}{self.SECRET_TAIL}'
        url = f'postgresql://probeuser:{password}@localhost:5432/map-db'

        try:
            ingest.target_from_url(url)
        except ingest.CannotRunError as failure:
            message = str(failure)
        else:
            # Some separators parse into a target rather than failing. Nothing
            # was printed, so there is nothing to leak.
            return

        assert password not in message
        assert self.SECRET_HEAD not in message
        assert self.SECRET_TAIL not in message
        assert url not in message

    def test_a_parse_failure_does_not_chain_the_original(self):
        """`from None`, so a traceback cannot print what the message would not."""
        with pytest.raises(ingest.CannotRunError) as failure:
            ingest.target_from_url(
                f'postgresql://u:{self.SECRET_HEAD}/x@localhost:5432/db')

        assert failure.value.__cause__ is None
        assert failure.value.__context__ is None or \
            failure.value.__suppress_context__

    @pytest.mark.parametrize('url', [
        'postgresql://map:ab/cd@localhost:5432/map-db',
        'postgresql://map:ab#cd@localhost:5432/map-db',
        'postgresql://map:map@localhost:not-a-port/map-db',
        'host=localhost port=5432 dbname=map-db user=map password=map',
    ])
    def test_a_url_that_will_not_parse_is_a_failure_not_a_traceback(self, url):
        """Each of these left main() as an uncaught ValueError, so exit 1."""
        with pytest.raises(ingest.CannotRunError):
            ingest.target_from_url(url)


# A delivery is either a file per source layer or one file holding them all.
# The second is the EAO GeoPackage, and before source_paths() the zip in
# stage() silently dropped every layer after the first - staging a third of the
# extract and reporting it as the whole thing.

def test_one_file_per_source_layer_is_paired_in_order():
    """Three shapefiles, read in the order the spec lists its layers."""
    paths = [Path(f'/tmp/{name}.shp') for name in ('a', 'b', 'c')]
    assert ingest.source_paths(EAO_PROJECT_DATA, paths) == paths


def test_a_single_file_is_read_once_per_source_layer():
    """The EAO delivery: three feature classes in one GeoPackage."""
    one = Path('/tmp/EAOProjectData.gpkg')
    assert ingest.source_paths(EAO_PROJECT_DATA, [one]) == [one, one, one]


def test_a_count_that_is_neither_cannot_run():
    """Two files for three layers is a mistake, not a delivery to guess at."""
    paths = [Path('/tmp/a.shp'), Path('/tmp/b.shp')]
    with pytest.raises(ingest.CannotRunError, match='source layer'):
        ingest.source_paths(EAO_PROJECT_DATA, paths)


def test_a_single_source_layer_still_pairs():
    """A delivery where one file holds the one layer."""
    one = Path('/tmp/EAOPoly.gpkg')
    spec = replace(EAO_PROJECT_DATA, sources=EAO_PROJECT_DATA.sources[:1])
    assert ingest.source_paths(spec, [one]) == [one]


# Where a layer's style comes from. PIP translates the .lyrx it is delivered
# as; EAO is delivered as geometry and the style is ours.

def test_a_spec_that_owns_its_style_needs_no_lyrx():
    """build_style must not reach for a file that is never delivered."""
    style, manifest = ingest.build_style(EAO_PROJECT_DATA, None)
    assert manifest['field'] == 'style_category'
    assert style['layers']


def test_an_owned_style_names_the_mvt_layer():
    """A style says how to draw; the ingest is what knows where from."""
    style, _ = ingest.build_style(EAO_PROJECT_DATA, None)
    for layer in style['layers']:
        assert layer['sourceLayer'] == 'eao_project_data'


def test_a_translated_style_still_requires_its_lyrx():
    """No file for PIP's colours is a usage error, not a refusal."""
    with pytest.raises(ingest.CannotRunError, match='--lyrx'):
        ingest.build_style(PIP_CONSULTATION_AREAS, None)


# What a load changed, per feature. The pre-transform comparison cannot answer
# this: it runs before the transform, matches on the label and reads only the
# geometry, so an attribute-only fix never reaches it - 168 of them in the
# 16/10/2026 delivery, which it would have reported as one change.

class RecordingCursor:
    """Records the SQL it is given and answers with fixed counts."""

    def __init__(self, result=(1, 2, 3)):
        """Hold the statements, so a test can read the SQL that was built."""
        self.statements = []
        self._result = result

    def execute(self, sql, params=None):
        """Record one statement instead of running it."""
        self.statements.append((sql, params))

    def fetchone(self):
        """Answer with the counts the real query would return."""
        return self._result


def _history_sql(cursor):
    """Find the diff statement, past the counts rebuilt_from_empty asks first."""
    return next(sql for sql, _ in cursor.statements if 'INSERT INTO' in sql)


def _history_params(cursor):
    """Return the parameters bound to that statement."""
    return next(params for sql, params in cursor.statements if 'INSERT INTO' in sql)


def test_the_stored_rows_are_copied_aside_before_the_transform():
    """The transform truncates, so the diff has to hold its own copy."""
    cursor = RecordingCursor()

    ingest.capture_previous(cursor, EAO_PROJECT_DATA)

    sql = cursor.statements[0][0]
    assert 'CREATE TEMP TABLE' in sql
    assert 'ON COMMIT DROP' in sql
    assert EAO_PROJECT_DATA.target_table in sql


def test_the_copy_does_not_outlive_the_load():
    """A rollback and a commit must both clear it, or the next load sees it."""
    cursor = RecordingCursor()
    ingest.capture_previous(cursor, EAO_PROJECT_DATA)
    assert 'ON COMMIT DROP' in cursor.statements[0][0]


def test_history_is_written_where_it_cannot_be_rebuilt():
    """In app, not cache: the cache schema is reloadable and this is not."""
    assert ingest.HISTORY_TABLE.startswith('app.')


def test_history_records_all_three_kinds_of_change():
    """Added, changed and removed, in one statement."""
    cursor = RecordingCursor()

    counts = ingest.write_feature_history(
        cursor, EAO_PROJECT_DATA, 'EAOProjectData16102026.gpkg', 'abc123')

    sql = _history_sql(cursor)
    for change in ("'added'", "'changed'", "'removed'"):
        assert change in sql
    assert counts == {'added': 1, 'removed': 2, 'changed': 3}


def test_history_compares_the_columns_the_registry_names():
    """One list of columns, so the diff cannot drift from what is served."""
    cursor = RecordingCursor()
    layer = LOCAL_LAYERS[EAO_PROJECT_DATA.object_name]

    ingest.write_feature_history(cursor, EAO_PROJECT_DATA, 'x.gpkg', 'abc')

    sql = _history_sql(cursor)
    for column in layer.detail_columns:
        assert f"'{column}'" in sql or column == layer.key


def test_history_keys_on_the_layers_own_key():
    """Key on EAO's GlobalID: without it there is nothing to hang a history on."""
    cursor = RecordingCursor()
    layer = LOCAL_LAYERS[EAO_PROJECT_DATA.object_name]

    ingest.write_feature_history(cursor, EAO_PROJECT_DATA, 'x.gpkg', 'abc')

    assert f'p.{layer.key} = c.{layer.key}' in _history_sql(cursor)


def test_history_stores_the_geometry_only_where_it_changed():
    """Geometry is the bulk of this data; most deliveries do not touch it."""
    cursor = RecordingCursor()

    ingest.write_feature_history(cursor, EAO_PROJECT_DATA, 'x.gpkg', 'abc')

    assert ('CASE WHEN d.geom_changed THEN d.previous_geom END'
            in _history_sql(cursor))


def test_history_names_the_delivery_that_made_the_change():
    """So a row here can be tied to the load that wrote it."""
    cursor = RecordingCursor()

    ingest.write_feature_history(
        cursor, EAO_PROJECT_DATA, 'EAOProjectData16102026.gpkg', 'abc123')

    params = _history_params(cursor)
    assert params['source_name'] == 'EAOProjectData16102026.gpkg'
    assert params['digest'] == 'abc123'
    assert params['object_name'] == EAO_PROJECT_DATA.object_name


def test_only_a_layer_that_asks_for_history_keeps_it():
    """It needs a key that is the same feature's from one delivery to the next."""
    assert EAO_PROJECT_DATA.track_history is True
    assert PIP_CONSULTATION_AREAS.track_history is False


def test_the_counts_recorded_are_the_ones_the_transform_produced():
    """Falling back to the pre-transform lists would under-report a data fix."""
    comparison = LoadComparison(
        existing_areas=953, staged_areas=953,
        existing_vertices=1, staged_vertices=1,
        changed=['one name the label comparison noticed'],
    )
    assert comparison.counted('changed') == 1

    comparison.changed_count = 168
    assert comparison.counted('changed') == 168
    assert comparison.counted('added') == 0


def test_a_quiet_load_says_so():
    """Most scheduled runs change nothing, and should read that way."""
    assert 'no feature changed' in ingest.describe_changes(
        {'added': 0, 'changed': 0, 'removed': 0})


def test_a_load_that_changed_things_counts_them():
    """The operator's one line of what happened."""
    line = ingest.describe_changes({'added': 2, 'changed': 168, 'removed': 1})
    assert '2 added' in line and '168 changed' in line and '1 removed' in line
