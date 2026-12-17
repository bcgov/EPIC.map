"""Live layers held in Redis, for no longer than BCGW agreed to.

Only what every user is shown alike: tiles, and the simplified province they are cut from below
zoom 9. Never an area's contacts or a What's here answer. map-redis keeps nothing on disk.
"""
import base64
import json
import threading
import time
from typing import Optional, Tuple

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
    def put(cls, key: str, value: bytes, read: float) -> bool:
        """Hold `value` under `key` until LIVE_CACHE_SECONDS after `read`, the BCGW read it came from; True if held."""
        seconds = int(LIVE_CACHE_SECONDS - (time.time() - read))
        if seconds < 1:
            return False
        try:
            cls._redis().set(PREFIX + key, value, ex=seconds)
        except redis.RedisError as exc:
            cls._warn('write', exc)
            return False
        return True

    @classmethod
    def get_rows(cls, key: str) -> Optional[Tuple[list, float]]:
        """Return the rows held under `key`, each `shape` back to bytes, and when they were read."""
        held = cls.get(key)
        if held is None:
            return None
        held = json.loads(held)
        return [{**row, 'shape': base64.b64decode(row['shape'])} for row in held['rows']], held['read']

    @classmethod
    def put_rows(cls, key: str, rows: list, read: float) -> bool:
        """Hold rows of JSON values plus a bytes `shape`, read from the BCGW at `read`; True if held."""
        return cls.put(key, json.dumps({
            'read': read,
            'rows': [{**row, 'shape': base64.b64encode(row['shape']).decode()} for row in rows],
        }).encode(), read)

    @classmethod
    def seconds_left(cls, key: str) -> Optional[int]:
        """Return how much longer `key` is held, or None if it is not."""
        try:
            left = cls._redis().ttl(PREFIX + key)
        except redis.RedisError as exc:
            cls._warn('read', exc)
            return None
        # Negative when the key is gone or has no expiry.
        return left if left >= 0 else None

    @classmethod
    def answers(cls) -> bool:
        """Whether Redis can be reached."""
        try:
            return bool(cls._redis().ping())
        except redis.RedisError as exc:
            cls._warn('reach', exc)
            return False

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
