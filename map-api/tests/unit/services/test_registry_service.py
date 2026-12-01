"""Tests for the secured layer registry."""
import pytest

from map_api.services.registry_service import (
    SECURED_LAYERS, enabled_secured_layers, is_secured_hidden, validate_secured_layers)


RAAD = 'WHSE_ARCHAEOLOGY.RAAD_TFM_SITE'


def test_known_names_pass_validation():
    """Every registered layer may be listed."""
    validate_secured_layers(list(SECURED_LAYERS))


def test_an_unknown_name_fails_validation():
    """A typo fails start-up rather than seeding nothing."""
    with pytest.raises(ValueError, match='WHSE_NOT.A_LAYER'):
        validate_secured_layers([RAAD, 'WHSE_NOT.A_LAYER'])


def test_only_listed_layers_are_enabled(app, monkeypatch):
    """The environment chooses, in its own order."""
    monkeypatch.setitem(app.config, 'SGW_LAYERS', [RAAD])

    with app.app_context():
        assert list(enabled_secured_layers()) == [RAAD]
        assert is_secured_hidden(RAAD) is False
        assert all(is_secured_hidden(name) for name in SECURED_LAYERS if name != RAAD)


def test_nothing_is_enabled_by_default(app):
    """Environments opt in."""
    with app.app_context():
        assert enabled_secured_layers() == {}
