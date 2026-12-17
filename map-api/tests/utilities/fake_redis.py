"""Enough of redis.Redis for the live layer cache, held in a dict."""
import redis


class FakeRedis:
    """Values in a dict, each with the expiry it was set with; `down` refuses every call."""

    def __init__(self, down: bool = False):
        """Start empty."""
        self.values = {}
        self.expiries = {}
        self.down = down

    def get(self, key):
        """Return the value held under `key`, or None."""
        self._answer()
        return self.values.get(key)

    def set(self, key, value, ex=None):
        """Hold `value` under `key`, recording its expiry."""
        self._answer()
        self.values[key] = value
        self.expiries[key] = ex
        return True

    def ttl(self, key):
        """Return the expiry `key` was set with, -1 if none, or -2 if it is not held."""
        self._answer()
        if key not in self.values:
            return -2
        return -1 if self.expiries[key] is None else self.expiries[key]

    def ping(self):
        """Answer, unless down."""
        self._answer()
        return True

    def _answer(self):
        if self.down:
            raise redis.ConnectionError('Error 111 connecting to map-redis:6379. Connection refused.')
