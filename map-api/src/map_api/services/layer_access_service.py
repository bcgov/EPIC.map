"""Decides who may see a layer whose custodian restricts it."""
from flask import g

from map_api.utils import token as token_utils

# A layer's viewers rule meaning anyone signed in with IDIR.
ANY_IDIR = 'idir'

# Where a layer's Keycloak group lives. Its own top-level group, so no app's role grant removes it.
LAYER_GROUP_ROOT = '/MAP_LAYERS'


class LayerAccessService:
    """Per-user access to restricted layers."""

    @staticmethod
    def may_view(viewers: str) -> bool:
        """Whether the signed-in user meets a layer's viewers rule; no user means no."""
        claims = getattr(g, 'token_info', None)
        if viewers == ANY_IDIR:
            return token_utils.is_idir(claims)
        wanted = _path(viewers)
        return any(_path(group) == wanted for group in token_utils.groups(claims))


def _path(group: str) -> str:
    """Normalise a group path for comparison: one leading slash, no trailing one, any case."""
    return '/' + str(group).strip().strip('/').casefold()
