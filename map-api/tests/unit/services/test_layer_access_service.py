"""Tests for who may see a restricted layer."""
import pytest
from flask import g

import map_api.services.local_layer_service as service_module
from map_api.services.layer_access_service import ANY_IDIR, LAYER_GROUP_ROOT, LayerAccessService
from map_api.services.local_layer_service import LOCAL_LAYERS, PIP_OBJECT_NAME, is_hidden
from tests.utilities.factory_utils import BCEID_AUTH_GUID, idir_claims, layer_viewers, non_idir_claims


GROUP = f'{LAYER_GROUP_ROOT}/FN_TERRITORIAL_WS_ZONES'


def may_view(app, claims, viewers):
    """Ask on behalf of a user holding these claims."""
    with app.app_context():
        g.token_info = claims
        return LayerAccessService.may_view(viewers)


@pytest.mark.parametrize('claims, expected', [
    (idir_claims(), True),
    # The rule EPIC.auth and Centre use: loginSource first, then the username.
    (idir_claims(preferred_username='someone', loginSource='IDIR'), True),
    (idir_claims(loginSource='bceidboth'), False),
    (non_idir_claims(), False),
    (non_idir_claims(loginSource=None), False),
    ({'preferred_username': BCEID_AUTH_GUID}, False),
    ({}, False),
    (None, False),
], ids=['idir username', 'idir login source', 'bceid login source', 'bceid', 'bceid username',
        'bceid claims alone', 'no claims', 'no token'])
def test_any_idir_admits_only_idir_users(app, claims, expected):
    """Refuse a BCeID user, or no user at all."""
    assert may_view(app, claims, ANY_IDIR) is expected


@pytest.mark.parametrize('groups, expected', [
    (['/TRACK/VIEWER', GROUP], True),
    ([GROUP.lower()], True),
    ([GROUP.lstrip('/') + '/'], True),
    (['/TRACK/VIEWER'], False),
    ([f'{LAYER_GROUP_ROOT}/FN_SOC_TERRITORIAL_WS_ZONES'], False),
    ([LAYER_GROUP_ROOT], False),
    ([f'{GROUP}_EXTRA'], False),
    ([f'{GROUP}/CHILD'], False),
    ([], False),
], ids=['member', 'any case', 'slashes', 'no layer group', 'sibling', 'parent', 'longer name', 'child', 'none'])
def test_a_group_rule_admits_only_its_members(app, groups, expected):
    """An exact match on the full path; nearby groups grant nothing."""
    assert may_view(app, idir_claims(groups=groups), GROUP) is expected


def test_a_group_rule_refuses_without_a_token(app):
    """No claims to read means no."""
    assert may_view(app, None, GROUP) is False


def test_outside_a_request_a_restricted_layer_is_hidden(app):
    """Nothing set on g at all still refuses."""
    with app.app_context():
        assert is_hidden(PIP_OBJECT_NAME)


def test_a_group_rule_hides_the_layer_from_others(app, monkeypatch):
    """is_hidden reads the layer's own rule."""
    layer_viewers(monkeypatch, PIP_OBJECT_NAME, GROUP)

    with app.app_context():
        g.token_info = idir_claims()
        hidden = is_hidden(PIP_OBJECT_NAME)
        g.token_info = idir_claims(groups=['/TRACK/VIEWER', GROUP])
        shown = not is_hidden(PIP_OBJECT_NAME)

    assert hidden and shown


def test_pip_is_open_to_any_idir_user():
    """The custodian's rule, 2026-12-22."""
    assert LOCAL_LAYERS[PIP_OBJECT_NAME].viewers == ANY_IDIR


def test_every_live_layer_names_its_viewers():
    """BCGW trusts us to check, so a warehouse layer cannot ship open."""
    assert [name for name, layer in LOCAL_LAYERS.items() if layer.live_reader and layer.viewers is None] == []


@pytest.mark.parametrize('viewers', [
    '/TRACK/FN_TERRITORIAL_WS_ZONES',
    'FN_TERRITORIAL_WS_ZONES',
    f'{LAYER_GROUP_ROOT}/',
    LAYER_GROUP_ROOT,
    f'{LAYER_GROUP_ROOT}X/FN_TERRITORIAL_WS_ZONES',
])
def test_a_group_rule_outside_the_layer_root_is_refused(monkeypatch, viewers):
    """Under an app's group, Centre's role grant would remove it."""
    layer_viewers(monkeypatch, PIP_OBJECT_NAME, viewers)

    with pytest.raises(RuntimeError, match=LAYER_GROUP_ROOT):
        service_module._check_viewers()  # pylint: disable=protected-access


def test_a_group_rule_under_the_layer_root_is_accepted(monkeypatch):
    """The FN layers' groups will look like this."""
    layer_viewers(monkeypatch, PIP_OBJECT_NAME, GROUP)

    service_module._check_viewers()  # pylint: disable=protected-access
