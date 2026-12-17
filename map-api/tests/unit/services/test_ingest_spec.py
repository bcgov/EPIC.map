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
"""The ingest descriptors agree with what serves them, and with the files on disk.

These are the checks that replace a single merged registry. The ingest spec and
LOCAL_LAYERS are two structures describing one layer, and every way they can
drift is a failure nobody would see at the time: a missing SQL file surfaces
part way through a load, a shared lock key surfaces as a scheduled run that
does nothing, and an object_name nothing serves surfaces as a table no tile
ever reads.
"""

from dataclasses import replace
from pathlib import Path

import pytest

from map_api.services.local_layer_service import LOCAL_LAYERS, ogr
from map_api.services.local_layer_service.ingest_spec import (
    EAO_PROJECT_DATA, INGEST_SPECS, PIP_CONSULTATION_AREAS, _check_rows)


# The specs that stage rows into a table here. A live layer's loads only its .lyrx.
ROW_SPECS = sorted(name for name, spec in INGEST_SPECS.items() if not spec.styles_only)

API_ROOT = Path(__file__).resolve().parents[3]
SQL_ROOT = API_ROOT / 'scripts' / 'sql'
INGEST_DOCKERFILE = API_ROOT / 'Dockerfile.ingest'


@pytest.mark.parametrize('name', sorted(INGEST_SPECS))
def test_spec_names_a_served_layer(name):
    """An ingest that nothing serves loads into a table no tile reads."""
    spec = INGEST_SPECS[name]
    assert spec.object_name in LOCAL_LAYERS


@pytest.mark.parametrize('name', ROW_SPECS)
def test_target_table_comes_from_the_serving_registry(name):
    """The transform must write the table the tile SQL reads."""
    spec = INGEST_SPECS[name]
    assert spec.target_table == LOCAL_LAYERS[spec.object_name].table


@pytest.mark.parametrize('name', ROW_SPECS)
def test_staging_table_is_not_the_target(name):
    """Staging into the served table would show a half-loaded extract."""
    spec = INGEST_SPECS[name]
    assert spec.staging_table != spec.target_table


def test_lock_keys_are_distinct():
    """A shared key makes one layer's ingest a silent no-op during another's."""
    keys = [spec.lock_key for spec in INGEST_SPECS.values()]
    assert len(keys) == len(set(keys))


@pytest.mark.parametrize('name', ROW_SPECS)
def test_the_layers_sql_files_exist(name):
    """Fixed filenames, so a spec carries a directory rather than three paths."""
    spec = INGEST_SPECS[name]
    directory = SQL_ROOT / spec.sql_dir
    assert (directory / 'validate.sql').is_file()
    assert (directory / 'transform.sql').is_file()
    for source in spec.sources:
        assert (directory / source.select).is_file()


@pytest.mark.parametrize('name', ROW_SPECS)
def test_every_source_layer_is_named_in_its_select(name):
    """The FROM clause is what actually chooses the layer; the spec must agree.

    ogr2ogr is handed the select, not the layer name, so a spec naming one
    layer beside a select reading another would stage the wrong features and
    report the right ones.
    """
    spec = INGEST_SPECS[name]
    for source in spec.sources:
        select = (SQL_ROOT / spec.sql_dir / source.select).read_text(encoding='utf-8')
        assert source.name in select


@pytest.mark.parametrize('name', ROW_SPECS)
def test_the_style_coverage_column_is_a_staged_column(name):
    """The guard matches the .lyrx's classes against this column's values.

    Naming a column the staging table does not have would make the coverage
    check find nothing and refuse every load of the layer - which reads as a
    bad delivery rather than as a bad spec.
    """
    spec = INGEST_SPECS[name]
    if spec.owns_style:
        pytest.skip(f'{name} owns its style, so there is no coverage to check')
    column = spec.style_coverage_column
    select = (SQL_ROOT / spec.sql_dir / spec.sources[0].select).read_text(
        encoding='utf-8')
    assert column.upper() in select.upper()


def test_a_live_layer_loads_only_its_lyrx():
    """PIP is read from the BCGW, so its delivery is the custodian's colours alone."""
    assert PIP_CONSULTATION_AREAS.styles_only
    assert LOCAL_LAYERS[PIP_CONSULTATION_AREAS.object_name].live_reader is not None
    assert PIP_CONSULTATION_AREAS.s3.sources == ()
    assert PIP_CONSULTATION_AREAS.s3.lyrx


@pytest.mark.parametrize('spec, message', [
    (replace(PIP_CONSULTATION_AREAS, sources=EAO_PROJECT_DATA.sources), 'read live'),
    (replace(PIP_CONSULTATION_AREAS, track_history=True), 'neither own'),
    (replace(EAO_PROJECT_DATA, sources=()), 'needs sources'),
    (replace(EAO_PROJECT_DATA, sql_dir=None), 'needs sources'),
])
def test_rows_must_match_how_the_layer_is_served(spec, message):
    """Rows staged for a live layer fill nothing; a hosted layer without them stays empty."""
    with pytest.raises(RuntimeError, match=message):
        _check_rows('test', spec)


# Where the scheduled ingest fetches from. These four are enforced at import by
# ingest_spec._check_s3, so a bad spec cannot be loaded at all - but they are
# asserted here as well, because the thing they protect against is a change made
# months from now to a layer nobody is thinking about, and a failing test says
# which invariant was broken where an ImportError does not.

def _s3_keys(spec) -> list:
    """Every key the delivery is fetched from, the .lyrx included where there is one."""
    keys = list(spec.s3.sources)
    if spec.s3.lyrx is not None:
        keys.append(spec.s3.lyrx)
    return keys


@pytest.mark.parametrize('name', sorted(INGEST_SPECS))
def test_s3_names_one_key_per_source_layer(name):
    """stage() pairs the keys against the source layers.

    Fewer keys than layers stages a subset and reports it as a whole extract,
    which is the one failure this pipeline is not otherwise built to catch: the
    rows that arrive are all valid. One key is the exception, being a file that
    holds every layer.
    """
    spec = INGEST_SPECS[name]
    if spec.s3 is None:
        pytest.skip(f'{name} is loaded from files only')
    assert len(spec.s3.sources) in (1, len(spec.sources))


@pytest.mark.parametrize('name', sorted(INGEST_SPECS))
def test_s3_names_a_lyrx_key(name):
    """A layer styled from its delivered .lyrx must name one.

    Missing, the download succeeds and the style step refuses afterwards -
    having already spent the transfer.
    """
    spec = INGEST_SPECS[name]
    if spec.s3 is None:
        pytest.skip(f'{name} is loaded from files only')
    if spec.owns_style:
        pytest.skip(f'{name} owns its style, so no .lyrx is delivered')
    assert spec.s3.lyrx


@pytest.mark.parametrize('name', sorted(INGEST_SPECS))
def test_s3_keys_are_relative_to_the_bucket(name):
    """A leading slash asks for an object literally named '/gis_db/...'.

    Which comes back as a 404 that reads like a permissions problem.
    """
    spec = INGEST_SPECS[name]
    if spec.s3 is None:
        pytest.skip(f'{name} is loaded from files only')
    for key in _s3_keys(spec):
        assert key.strip()
        assert not key.startswith('/')


@pytest.mark.parametrize('name', sorted(INGEST_SPECS))
def test_s3_keys_land_under_distinct_filenames(name):
    """They are downloaded into one directory, so a shared basename loses a file."""
    spec = INGEST_SPECS[name]
    if spec.s3 is None:
        pytest.skip(f'{name} is loaded from files only')
    basenames = [key.rsplit('/', 1)[-1] for key in _s3_keys(spec)]
    assert len(set(basenames)) == len(basenames)


@pytest.mark.parametrize('name', sorted(INGEST_SPECS))
def test_several_source_layers_stage_as_generic_geometry(name):
    """The first ogr2ogr call creates the geometry column the rest append to.

    A typed column refuses the classes that follow, as a COPY failure part way
    through the staging rather than a check anywhere: EAOPoly created a
    MultiPolygon column and EAOLine could not be appended to it. Only a spec
    reading one layer may name a type.
    """
    spec = INGEST_SPECS[name]
    if len(spec.sources) == 1:
        pytest.skip(f'{name} stages one layer, so its type is its own')

    for source in spec.sources:
        assert source.geometry_type == 'GEOMETRY', (
            f'{name} stages {len(spec.sources)} layers into one table, so '
            f'{source.name} must not narrow the geometry column'
        )


def test_the_ingest_image_is_built_on_the_pinned_gdal():
    """The two ways of reaching ogr2ogr must be the same GDAL.

    A developer rehearses a load through GDAL_IMAGE; the CronJob performs it with
    the ogr2ogr inside Dockerfile.ingest. Nothing else connects those two, and if
    they drift the rehearsal stops being evidence about the real load - silently,
    because both would still succeed.
    """
    assert INGEST_DOCKERFILE.is_file()
    froms = [
        line.split(None, 1)[1].strip()
        for line in INGEST_DOCKERFILE.read_text(encoding='utf-8').splitlines()
        if line.strip().upper().startswith('FROM ')
    ]
    assert froms == [ogr.GDAL_IMAGE]
