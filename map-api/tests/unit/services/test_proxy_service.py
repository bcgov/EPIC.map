"""Tests for the BCGW connection, with a stand-in for the driver."""
import traceback
from unittest.mock import MagicMock, patch

import oracledb
import pytest

from map_api.exceptions import ServiceUnavailableError
from map_api.services.proxy_service import ProxyService


SETTINGS = {
    'BCGW_DB_HOST': 'bcgw.example',
    'BCGW_DB_PORT': '1521',
    'BCGW_DB_SERVICE': 'TEST.EXAMPLE',
    'BCGW_DB_USERNAME': 'proxy',
    'BCGW_DB_PASSWORD': 'not-a-real-password',
}


@pytest.fixture(autouse=True)
def no_pool(app, monkeypatch):
    """Start each test with no pool open, and the logger on."""
    monkeypatch.setattr(ProxyService, '_pool', None)
    # Alembic's fileConfig disables existing loggers once a test has run migrations.
    monkeypatch.setattr(app.logger, 'disabled', False)


@pytest.fixture()
def cursor(app, monkeypatch):
    """Return the cursor the service is given, with the account configured."""
    for name, value in SETTINGS.items():
        monkeypatch.setitem(app.config, name, value)
    with patch('map_api.services.proxy_service.oracledb.create_pool') as create_pool:
        connection = create_pool.return_value.acquire.return_value.__enter__.return_value
        given = connection.cursor.return_value.__enter__.return_value
        given.create_pool, given.connection = create_pool, connection
        with app.app_context():
            yield given


def oracle_error(code='ORA-00942', message='ORA-00942: secret value 12345'):
    """Return an Oracle error as the driver raises it."""
    return oracledb.DatabaseError(MagicMock(full_code=code, __str__=lambda _: message))


def test_rows_are_dicts_by_lower_case_column(cursor):
    """Binds are passed, not interpolated, and LOBs come back as values."""
    cursor.description = [('CNSLTN_AREA_GUID',), ('SHAPE',)]
    cursor.__iter__.return_value = iter([('A1', b'wkb')])

    assert ProxyService.rows('select 1', guid='A1') == [{'cnsltn_area_guid': 'A1', 'shape': b'wkb'}]
    cursor.execute.assert_called_once_with('select 1', {'guid': 'A1'}, fetch_lobs=False)
    assert cursor.connection.call_timeout == 8_000


def test_the_pool_is_opened_once_and_capped_at_three(cursor):
    """Three is what BCGW was asked for."""
    cursor.description = []
    cursor.__iter__.side_effect = lambda: iter([])

    ProxyService.rows('select 1')
    ProxyService.rows('select 2')

    cursor.create_pool.assert_called_once()
    assert (cursor.create_pool.call_args.kwargs['min'], cursor.create_pool.call_args.kwargs['max']) == (0, 3)


def test_a_long_bind_is_sent_as_a_clob(cursor):
    """A selection outline is longer than an Oracle string may be."""
    cursor.description = []
    cursor.__iter__.return_value = iter([])

    ProxyService.rows('select 1', clobs=('outline',), outline='POLYGON(...)')

    cursor.setinputsizes.assert_called_once_with(outline=oracledb.DB_TYPE_CLOB)


def test_a_failure_is_unavailable_and_logs_only_its_code(cursor, caplog):
    """An Oracle message can quote the row it failed on."""
    cursor.execute.side_effect = oracle_error()

    with pytest.raises(ServiceUnavailableError) as raised:
        ProxyService.rows('select 1')

    # Raised from None, so a logged traceback does not carry Oracle's message either.
    assert raised.value.__suppress_context__
    assert 'secret value' not in ''.join(traceback.format_exception(raised.value))
    assert 'ORA-00942' in caplog.text
    assert 'secret value' not in caplog.text


def test_batches_come_a_set_size_at_a_time_on_one_connection(cursor):
    """So reading the whole province never holds all of it at once."""
    cursor.description = [('CNSLTN_AREA_GUID',)]
    cursor.fetchmany.side_effect = [[('A1',), ('A2',)], [('A3',)], []]

    assert list(ProxyService.batches('select 1', 2)) == [
        [{'cnsltn_area_guid': 'A1'}, {'cnsltn_area_guid': 'A2'}], [{'cnsltn_area_guid': 'A3'}]]
    cursor.execute.assert_called_once_with('select 1', {}, fetch_lobs=False)
    cursor.fetchmany.assert_called_with(2)
    assert cursor.arraysize == 2
    cursor.create_pool.return_value.acquire.assert_called_once()


def test_batches_left_part_way_give_their_connection_back(cursor):
    """As a build that fails between batches does."""
    cursor.description = [('CNSLTN_AREA_GUID',)]
    cursor.fetchmany.side_effect = [[('A1',)], [('A2',)], []]

    batches = ProxyService.batches('select 1', 1)
    next(batches)
    batches.close()

    cursor.create_pool.return_value.acquire.return_value.__exit__.assert_called_once()


def test_a_failure_between_batches_is_unavailable_and_logs_only_its_code(cursor, caplog):
    """Fetching is a round trip too."""
    cursor.description = [('CNSLTN_AREA_GUID',)]
    cursor.fetchmany.side_effect = [[('A1',)], oracle_error()]

    with pytest.raises(ServiceUnavailableError):
        list(ProxyService.batches('select 1', 1))

    assert 'ORA-00942' in caplog.text
    assert 'secret value' not in caplog.text


def test_missing_settings_are_named_not_attempted(app, caplog):
    """The test config has no host, which is also what an environment without the secret has."""
    with app.app_context(), patch('map_api.services.proxy_service.oracledb.create_pool') as create_pool:
        with pytest.raises(ServiceUnavailableError):
            ProxyService.rows('select 1')

    create_pool.assert_not_called()
    assert 'BCGW_DB_HOST' in caplog.text
