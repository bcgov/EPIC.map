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
"""Tests for the favourite layer service."""
import pytest
from flask import g

from map_api.exceptions import BadRequestError, UnprocessableEntityError
from map_api.models.user_favourite_layer import UserFavouriteLayer
from map_api.services.user_favourite_layer_service import UserFavouriteLayerService
from tests.utilities.factory_utils import (
    SECOND_AUTH_GUID, SECOND_IDIR_USERNAME, bcdc_layer_payload, factory_favourite_folder, factory_favourite_layer,
    factory_user, idir_claims)


OTHER_OBJECT = 'WHSE_FOREST_TENURE.FTEN_RANGE_POLY_SVW'


def test_add_favourite_stores_the_layer(app, session):
    """Starring a layer writes a row the user owns."""
    user = factory_user()

    favourite, created = UserFavouriteLayerService.add_favourite(user.id, bcdc_layer_payload())

    assert created is True
    assert favourite.display_name == 'Indian Reserves'
    assert favourite.source == 'bcdc'


def test_add_favourite_refuses_past_the_cap(app, session, monkeypatch):
    """The cap lives in the service so a later caller cannot bypass it."""
    monkeypatch.setattr(
        'map_api.services.user_favourite_layer_service.MAX_FAVOURITE_LAYERS', 1
    )
    user = factory_user()
    UserFavouriteLayerService.add_favourite(user.id, bcdc_layer_payload())

    with pytest.raises(UnprocessableEntityError):
        UserFavouriteLayerService.add_favourite(
            user.id, bcdc_layer_payload(object_name=OTHER_OBJECT)
        )


def test_restarring_at_the_cap_is_still_allowed(app, session, monkeypatch):
    """The cap counts rows, and a repeat star adds none."""
    monkeypatch.setattr(
        'map_api.services.user_favourite_layer_service.MAX_FAVOURITE_LAYERS', 1
    )
    user = factory_user()
    first, _ = UserFavouriteLayerService.add_favourite(user.id, bcdc_layer_payload())

    with pytest.raises(UnprocessableEntityError):
        UserFavouriteLayerService.add_favourite(user.id, bcdc_layer_payload())

    assert UserFavouriteLayer.count_for_user(user.id) == 1
    assert first.id is not None


def test_remove_favourite_returns_none_for_another_users_row(app, session):
    """The resource turns None into a 204 that gives nothing away."""
    owner = factory_user(auth_guid=SECOND_AUTH_GUID, username=SECOND_IDIR_USERNAME)
    user = factory_user()
    favourite = factory_favourite_layer(owner.id)

    assert UserFavouriteLayerService.remove_favourite(favourite.id, user.id) is None
    assert UserFavouriteLayer.find_one_for_user(favourite.id, owner.id) is not None


def test_reorder_favourites_applies_the_new_order(app, session):
    """The list comes back in the order asked for, not the order it was in."""
    # An IDIR user, so the seeded PIP favourite is listed.
    g.token_info = idir_claims()
    user = factory_user()
    first = factory_favourite_layer(user.id)
    second = factory_favourite_layer(user.id, object_name=OTHER_OBJECT)
    listed = UserFavouriteLayerService.list_favourites(user.id)
    # Newest first, so the starting order is the reverse of the starring order.
    assert [row.id for row in listed if not row.restricted] == [second.id, first.id]
    # The seeded favourite shares the top level, so a reorder of it names it too.
    given = [row.id for row in listed if row.restricted]

    reordered = UserFavouriteLayerService.reorder_favourites(
        user.id, [first.id, second.id] + given
    )

    assert [row.id for row in reordered] == [first.id, second.id] + given
    assert [row.sort_order for row in reordered] == [1, 2, 3]


def test_reorder_favourites_rejects_a_missing_id(app, session):
    """A partial list would leave the rest at a position nobody chose."""
    user = factory_user()
    first = factory_favourite_layer(user.id)
    factory_favourite_layer(user.id, object_name=OTHER_OBJECT)

    with pytest.raises(BadRequestError):
        UserFavouriteLayerService.reorder_favourites(user.id, [first.id])


def test_reorder_favourites_rejects_a_duplicate_id(app, session):
    """One favourite cannot hold two positions."""
    user = factory_user()
    first = factory_favourite_layer(user.id)
    factory_favourite_layer(user.id, object_name=OTHER_OBJECT)

    with pytest.raises(BadRequestError):
        UserFavouriteLayerService.reorder_favourites(user.id, [first.id, first.id])


def test_reorder_favourites_rejects_an_unknown_id(app, session):
    """An id that is not a favourite means the client list is stale."""
    user = factory_user()
    first = factory_favourite_layer(user.id)

    with pytest.raises(BadRequestError):
        UserFavouriteLayerService.reorder_favourites(user.id, [first.id, 999999])


def test_reorder_favourites_rejects_another_users_id(app, session):
    """Refused the same way as an unknown id, so nothing is confirmed."""
    owner = factory_user(auth_guid=SECOND_AUTH_GUID, username=SECOND_IDIR_USERNAME)
    user = factory_user()
    theirs = factory_favourite_layer(owner.id)
    factory_favourite_layer(user.id)

    with pytest.raises(BadRequestError):
        UserFavouriteLayerService.reorder_favourites(user.id, [theirs.id])


def test_move_favourite_files_it_into_a_folder(app, session):
    """The layer is in the folder it was dropped on."""
    user = factory_user()
    folder = factory_favourite_folder(user.id)
    favourite = factory_favourite_layer(user.id)

    moved = UserFavouriteLayerService.move_favourite(favourite.id, user.id, folder.id)

    assert moved.folder_id == folder.id


def test_move_favourite_to_the_top_level(app, session):
    """None is the top level, so a layer can always come back out."""
    user = factory_user()
    folder = factory_favourite_folder(user.id)
    favourite = factory_favourite_layer(user.id, folder_id=folder.id)

    moved = UserFavouriteLayerService.move_favourite(favourite.id, user.id, None)

    assert moved.folder_id is None


def test_move_favourite_refuses_an_unknown_folder(app, session):
    """A folder deleted in another tab is a bad request, not a layer filed nowhere."""
    user = factory_user()
    favourite = factory_favourite_layer(user.id)

    with pytest.raises(BadRequestError):
        UserFavouriteLayerService.move_favourite(favourite.id, user.id, 999999)


def test_move_favourite_refuses_another_users_folder(app, session):
    """Refused the same way as an unknown folder, so nothing is confirmed."""
    owner = factory_user(auth_guid=SECOND_AUTH_GUID, username=SECOND_IDIR_USERNAME)
    user = factory_user()
    theirs = factory_favourite_folder(owner.id)
    favourite = factory_favourite_layer(user.id)

    with pytest.raises(BadRequestError):
        UserFavouriteLayerService.move_favourite(favourite.id, user.id, theirs.id)


def test_move_favourite_refuses_another_users_favourite(app, session):
    """None rather than an exception: the resource decides what to say."""
    owner = factory_user(auth_guid=SECOND_AUTH_GUID, username=SECOND_IDIR_USERNAME)
    user = factory_user()
    theirs = factory_favourite_layer(owner.id)
    folder = factory_favourite_folder(user.id)

    assert UserFavouriteLayerService.move_favourite(theirs.id, user.id, folder.id) is None
    assert theirs.folder_id is None


def test_reorder_favourites_is_scoped_to_one_folder(app, session):
    """The ids must be that folder's, not every favourite the user has."""
    user = factory_user()
    folder = factory_favourite_folder(user.id)
    factory_favourite_layer(user.id)
    filed = factory_favourite_layer(user.id, object_name=OTHER_OBJECT, folder_id=folder.id)

    rows = UserFavouriteLayerService.reorder_favourites(user.id, [filed.id], folder.id)

    assert [row.id for row in rows] == [filed.id]


def test_reorder_favourites_rejects_an_id_from_another_container(app, session):
    """A reorder cannot move a layer between folders; that is a move."""
    user = factory_user()
    folder = factory_favourite_folder(user.id)
    top_level = factory_favourite_layer(user.id)
    filed = factory_favourite_layer(user.id, object_name=OTHER_OBJECT, folder_id=folder.id)

    with pytest.raises(BadRequestError):
        UserFavouriteLayerService.reorder_favourites(user.id, [filed.id, top_level.id], folder.id)


def test_reorder_favourites_rejects_another_users_folder(app, session):
    """Refused before any position is written."""
    owner = factory_user(auth_guid=SECOND_AUTH_GUID, username=SECOND_IDIR_USERNAME)
    user = factory_user()
    theirs = factory_favourite_folder(owner.id)
    favourite = factory_favourite_layer(user.id)

    with pytest.raises(BadRequestError):
        UserFavouriteLayerService.reorder_favourites(user.id, [favourite.id], theirs.id)
