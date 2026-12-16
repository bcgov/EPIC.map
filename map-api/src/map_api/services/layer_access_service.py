"""Decides who may see a layer whose custodian restricts it."""
from flask import current_app, g

from map_api.utils.token import auth_guid


class LayerAccessService:
    """Per-user access to restricted layers."""

    @classmethod
    def may_view(cls, object_name: str) -> bool:
        """Whether the signed-in user may see this layer; no user means no."""
        guid = auth_guid(getattr(g, 'token_info', None))
        return bool(guid) and cls._is_entitled(guid, object_name)

    @staticmethod
    def _is_entitled(guid: str, object_name: str) -> bool:  # pylint: disable=unused-argument
        """Stand-in until ADAM can be read: one configured list for every layer."""
        allowed = current_app.config.get('RESTRICTED_LAYER_USERS') or []
        return guid.lower() in {user.lower() for user in allowed}
