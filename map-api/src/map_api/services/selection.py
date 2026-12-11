# Copyright © 2026 Province of British Columbia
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
"""A Select area selection: EAO features and the user's own imported ones."""

from typing import NamedTuple

from map_api.services.local_layer_service import EAO_OBJECT_NAME, LOCAL_LAYERS


class Selection(NamedTuple):
    """The selected features, and whose imported features may be read."""

    eao: list
    imported: list
    user_id: int

    def geometries(self, srid: int) -> str:
        """Return SQL selecting each selected feature's `geom` in `srid`; bind `params`."""
        # Interpolated from the registry and the caller's constant; the ids are bound.
        return f"""
            SELECT ST_Transform(e.geom, {int(srid)}) AS geom
            FROM {LOCAL_LAYERS[EAO_OBJECT_NAME].table} e
            WHERE e.feature_id = ANY(:selection)
            UNION ALL
            SELECT ST_Transform(f.geom, {int(srid)})
            FROM user_layer_features f
            JOIN user_layers l ON l.id = f.layer_id
            WHERE f.id = ANY(:imported_selection) AND l.user_id = :user_id
        """

    @property
    def params(self) -> dict:
        """Bind parameters for `geometries`."""
        return {'selection': self.eao, 'imported_selection': self.imported, 'user_id': self.user_id}
