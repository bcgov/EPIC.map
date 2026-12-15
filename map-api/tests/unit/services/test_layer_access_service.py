"""Tests for who may see a restricted layer."""
import pytest
from flask import g

from map_api.services.layer_access_service import LayerAccessService
from map_api.services.local_layer_service import LOCAL_LAYERS, PIP_OBJECT_NAME, is_hidden
from tests.utilities.factory_utils import SECOND_AUTH_GUID, TEST_AUTH_GUID, idir_claims, restrict_layers


@pytest.mark.parametrize('claims, allowed, expected', [
    (idir_claims(), [TEST_AUTH_GUID], True),
    (idir_claims(), [TEST_AUTH_GUID.upper()], True),
    (idir_claims(), [SECOND_AUTH_GUID], False),
    (idir_claims(), [], False),
    (None, [TEST_AUTH_GUID], False),
    ({}, [TEST_AUTH_GUID], False),
])
def test_only_a_listed_user_may_view(app, monkeypatch, claims, allowed, expected):
    """No token, no claims or no list all refuse."""
    restrict_layers(app, monkeypatch, *allowed)

    with app.app_context():
        g.token_info = claims
        assert LayerAccessService.may_view(PIP_OBJECT_NAME) is expected


def test_outside_a_request_a_restricted_layer_is_hidden(app, monkeypatch):
    """Nothing set on g at all still refuses."""
    restrict_layers(app, monkeypatch, TEST_AUTH_GUID)

    with app.app_context():
        assert is_hidden(PIP_OBJECT_NAME)


def test_nothing_is_restricted_while_the_check_is_off(app):
    """The default leaves every layer as it was."""
    with app.app_context():
        assert not [name for name in LOCAL_LAYERS if is_hidden(name)]


def test_pip_is_access_controlled():
    """Dropping the mark would open the layer without any other test failing."""
    assert LOCAL_LAYERS[PIP_OBJECT_NAME].access_controlled
