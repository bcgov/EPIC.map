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
"""Read-only BCGW queries, made as EPIC.map's Oracle proxy account.

The account is the application's, not the person's: callers must check the user first.
"""
import threading
from contextlib import contextmanager
from typing import Iterator, Optional

import oracledb
from flask import current_app

from map_api.exceptions import ServiceUnavailableError
from map_api.utils.constant import (
    BCGW_DB_CALL_TIMEOUT_MS, BCGW_DB_CONNECT_TIMEOUT_SECONDS, BCGW_DB_IDLE_SECONDS, BCGW_DB_MAX_CONNECTIONS,
    BCGW_DB_WAIT_MS)


UNAVAILABLE_MESSAGE = 'The BC Geographic Warehouse did not answer. Please try again.'

REQUIRED_SETTINGS = ('BCGW_DB_HOST', 'BCGW_DB_SERVICE', 'BCGW_DB_USERNAME', 'BCGW_DB_PASSWORD')


class ProxyService:
    """One small connection pool, opened on first use."""

    _pool: Optional[oracledb.ConnectionPool] = None
    _lock = threading.Lock()

    @classmethod
    def rows(cls, sql: str, clobs: tuple = (), **binds) -> list:
        """Return the rows of a query as dicts; `clobs` names the binds too long for a string."""
        with cls._cursor(sql, binds, clobs=clobs) as cursor:
            names = [column[0].lower() for column in cursor.description]
            return [dict(zip(names, row)) for row in cursor]

    @classmethod
    def batches(cls, sql: str, size: int, **binds) -> Iterator[list]:
        """Yield the rows of a query as dicts, `size` at a time, holding one connection throughout."""
        with cls._cursor(sql, binds, size=size) as cursor:
            names = [column[0].lower() for column in cursor.description]
            while rows := cursor.fetchmany(size):
                yield [dict(zip(names, row)) for row in rows]

    @classmethod
    @contextmanager
    def _cursor(cls, sql: str, binds: dict, clobs: tuple = (), size: Optional[int] = None):
        """Run a query; any Oracle failure while it is open, fetching included, is a 503."""
        try:
            with cls._connections().acquire() as connection:
                connection.call_timeout = BCGW_DB_CALL_TIMEOUT_MS
                with connection.cursor() as cursor:
                    if size:
                        # One round trip per batch.
                        cursor.arraysize, cursor.prefetchrows = size, size + 1
                    if clobs:
                        cursor.setinputsizes(**{name: oracledb.DB_TYPE_CLOB for name in clobs})
                    cursor.execute(sql, binds, fetch_lobs=False)
                    yield cursor
        except oracledb.Error as exc:
            # The code only: a message can quote the data.
            code = getattr(exc.args[0], 'full_code', None) if exc.args else None
            current_app.logger.error('A BCGW query failed: %s', code or type(exc).__name__)
            raise ServiceUnavailableError(UNAVAILABLE_MESSAGE) from None

    @classmethod
    def _connections(cls) -> oracledb.ConnectionPool:
        with cls._lock:
            if cls._pool is None:
                cls._pool = cls._open_pool()
            return cls._pool

    @staticmethod
    def _open_pool() -> oracledb.ConnectionPool:
        config = current_app.config
        missing = [name for name in REQUIRED_SETTINGS if not config.get(name)]
        if missing:
            current_app.logger.error('The BCGW cannot be queried: %s not set.', ', '.join(missing))
            raise ServiceUnavailableError(UNAVAILABLE_MESSAGE)

        # min=0 connects on the first query, not here.
        return oracledb.create_pool(
            user=config['BCGW_DB_USERNAME'],
            password=config['BCGW_DB_PASSWORD'],
            host=config['BCGW_DB_HOST'],
            port=int(config['BCGW_DB_PORT']),
            service_name=config['BCGW_DB_SERVICE'],
            min=0,
            max=BCGW_DB_MAX_CONNECTIONS,
            increment=1,
            timeout=BCGW_DB_IDLE_SECONDS,
            getmode=oracledb.POOL_GETMODE_TIMEDWAIT,
            wait_timeout=BCGW_DB_WAIT_MS,
            tcp_connect_timeout=BCGW_DB_CONNECT_TIMEOUT_SECONDS,
        )
