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
"""Layer registry reads and entitlement checks.

Entitlement is read from Postgres, never from the Redis catalogue index.
"""
from flask import current_app

from map_api.services.local_layer_service import PIP_OBJECT_NAME

# Secured warehouse layers the widget draws from SGW, and the name each is listed under.
SECURED_LAYERS = {
    PIP_OBJECT_NAME: 'Profiles of Indigenous People (PIP) - First Nation Consultation Areas',
    'WHSE_HUMAN_CULTURAL_ECONOMIC.FN_TERRITORIAL_WS_ZONES_SP': 'First Nation Territorial Zones',
    'WHSE_ARCHAEOLOGY.RAAD_TFM_SITE': 'RAAD Archaeological Sites',
}


def validate_secured_layers(names: list) -> None:
    """Refuse an SGW_LAYERS name the registry does not know, so a typo fails at start-up."""
    unknown = [name for name in names if name not in SECURED_LAYERS]
    if unknown:
        raise ValueError(f'SGW_LAYERS names unknown layers: {", ".join(unknown)}')


def enabled_secured_layers() -> dict:
    """Return the secured layers switched on here, with display names, in SGW_LAYERS order."""
    names = current_app.config.get('SGW_LAYERS') or []
    return {name: SECURED_LAYERS[name] for name in names if name in SECURED_LAYERS}


def is_secured_hidden(object_name: str) -> bool:
    """Whether this secured layer is switched off here."""
    return object_name not in enabled_secured_layers()
