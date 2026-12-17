"""Live layer tiles held in Redis, for no longer than BCGW agreed to.

Tiles only, which every user is shown alike: never an area's contacts or a What's here answer.
map-redis keeps nothing on disk.
"""
import threading
import time
from typing import Optional

import redis
from flask import current_app

from map_api.utils.constant import LIVE_CACHE_SECONDS, LIVE_CACHE_TIMEOUT_SECONDS


PREFIX = 'live:'


class LiveCache:
    """A Redis that does not answer is a miss, so the layer is read live instead."""

    _client: Optional[redis.Redis] = None
    _lock = threading.Lock()

    @classmethod
    def get(cls, key: str) -> Optional[bytes]:
        """Return what is held under `key`, or None."""
        try:
            return cls._redis().get(PREFIX + key)
        except redis.RedisError as exc:
            cls._warn('read', exc)
            return None

    @classmethod
    def put(cls, key: str, value: bytes, read: Optional[float] = None) -> None:
        """Hold `value` under `key` until LIVE_CACHE_SECONDS after `read`, the BCGW read it came from."""
        seconds = int(LIVE_CACHE_SECONDS - (time.time() - read)) if read else LIVE_CACHE_SECONDS
        if seconds < 1:
            return
        try:
            cls._redis().set(PREFIX + key, value, ex=seconds)
        except redis.RedisError as exc:
            cls._warn('write', exc)

    @classmethod
    def _redis(cls) -> redis.Redis:
        if cls._client is None:
            with cls._lock:
                if cls._client is None:
                    cls._client = redis.Redis.from_url(
                        current_app.config['REDIS_URL'],
                        socket_connect_timeout=LIVE_CACHE_TIMEOUT_SECONDS,
                        socket_timeout=LIVE_CACHE_TIMEOUT_SECONDS,
                    )
        return cls._client

    @staticmethod
    def _warn(action: str, exc: Exception) -> None:
        current_app.logger.warning('Could not %s the live layer cache: %s', action, type(exc).__name__)
