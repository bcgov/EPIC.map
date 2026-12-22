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
"""Constants."""

import os

from .enum import PermissionEnum


# A role group that grants no access to its app, e.g. /TRACK/NO_ROLE.
NO_ACCESS_ROLE = 'NO_ROLE'

# What a signed-in user can do before any Keycloak role says otherwise. Roles
# are still to be decided, so every authenticated IDIR user is a plain user;
# any client role the token does carry is added on top of this.
DEFAULT_PERMISSIONS = (PermissionEnum.USER,)

# PermissionEnum -> the Keycloak client role that grants it.
GROUP_MAP = {
    PermissionEnum.SUPERUSER: 'super_user',
    PermissionEnum.ADMIN: 'admin',
    PermissionEnum.USER: 'user',
    PermissionEnum.VIEWER: 'viewer',
}

# Where an applied layer came from. Only the bc catalogue is written currently.
LAYER_SOURCE_BCDC = 'bcdc'

# A layer we host ourselves, loaded into the cache schema from an extract rather
# than drawn from the warehouse. Not yet written to user_applied_layers: the
# widget toggles these outside the applied set while the approach is proven.
LAYER_SOURCE_LOCAL = 'local'

# How long the browser may reuse one of our vector tiles. The rows behind it
# change when someone reloads the extract, which is on the order of months, so
# this is short only because a stale tile is invisible until someone notices a
# boundary has not moved. Without it the application's no-store default has the
# browser refetch every tile on every pan.
LOCAL_TILE_CACHE_SECONDS = 300

# Opacity is stored as a percentage rather than a fraction.
DEFAULT_LAYER_OPACITY = 100
MIN_LAYER_OPACITY = 0
MAX_LAYER_OPACITY = 100

# Max layers per map for performance
MAX_APPLIED_LAYERS_PER_MAP = 50

# A BCGW object name, e.g. WHSE_ADMIN_BOUNDARIES.CLAB_INDIAN_RESERVES. Excludes
# ':' (smuggling another namespace past the client's 'pub:' prefix), ',' (many
# layers in one LAYERS=) and '/?#%' and whitespace (escaping the parameter, or
# the path segment of an outbound URL).
OBJECT_NAME_PATTERN = r'^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$'

# An opaque id the client picks for itself, used only to tell one map's clicks
# from another's. It reaches a cache key, so it is held to characters that
# cannot mean anything there - and capped, because nothing about it is trusted.
CLIENT_ID_PATTERN = r'^[A-Za-z0-9_-]{1,64}$'

# BCGW's public OWS endpoint for one warehouse object. Only ever formatted with
# an object name the schema has already validated - the path segment is what
# stops a crafted name addressing another host.
BCGW_OWS_URL = 'https://openmaps.gov.bc.ca/geo/pub/{object_name}/ows'

# WFS over a province-wide table is not always quick, but a user is watching a
# button, so this gives up well before they do. Measured hops run 0.1-1.0s, so
# this is roughly eight times the worst observed - generous without being the
# kind of number that lets one slow layer own a worker thread.
BCGW_WFS_TIMEOUT_SECONDS = 8

# Half-widths, in degrees, of the windows searched outwards from the user for a
# feature to zoom to. The last is most of the province: past that, "near you"
# has stopped meaning anything and the first feature is as good an answer.
NEAREST_SEARCH_WINDOWS_DEGREES = (0.5, 2.0, 8.0, 32.0)

# Entries the in-process cache will hold before it starts evicting the oldest.
# flask-caching defaults to 500, which the nearest-feature answers alone can
# fill: one per layer per quarter-degree of map, and an evicted entry costs
# another second of the BCGW's time. Each entry is a handful of floats, so tens
# of thousands would still be a rounding error against the pod's memory limit.
CACHE_ENTRY_LIMIT = 5000

# How long a found feature is worth remembering. Warehouse geometry is revised
# on a scale of months, and a stale box only sends the user somewhere the layer
# used to be - so this leans long, which is what keeps the BCGW call rare.
NEAREST_CACHE_TTL_SECONDS = 24 * 60 * 60

# Callers are bucketed to this many degrees before the cache is consulted, so
# two users looking at roughly the same place share an answer instead of each
# missing on their own exact centre. Roughly 28 km of latitude - well inside the
# smallest search window, so the bucket cannot change which window wins.
NEAREST_CACHE_PRECISION_DEGREES = 0.25

# British Columbia as [west, south, east, north] - the same box the widget opens
# on. The last resort of the nearest-feature search, for a layer whose features
# are all elsewhere and too heavy to measure: somewhere in the province is a
# poor answer, but it is the honest one and it beats a dead button.
BC_EXTENT = (-139.1, 48.2, -114.0, 60.1)

# Bytes of feature geometry this pod will carry before it stops reading. A
# single BCGW polygon can run past half a megabyte of coordinates - watershed
# groups do - and decompressing and parsing that holds the GIL on a quarter of a
# core, stalling every other request in the process. Set well above the few
# kilobytes a feature actually weighs, so this bounds the tail rather than
# shaping the common answer.
#
# Both readers of a feature share it and neither is left with nothing: a search
# frames the camera on its window instead, and a click keeps the feature's
# attributes and shows it through the warehouse's own tiles rather than an
# outline of its own.
BCGW_GEOMETRY_BYTE_LIMIT = 128 * 1024

# Bytes of a capabilities document this pod will carry. Separate from the
# geometry cap because the two failures are not alike: a feature too big to
# carry has the search window to fall back on, whereas a capabilities document
# cut short has no floor in it to read, and reading that as "declares no limit"
# is the exact fault the min-zoom endpoint exists to remove. Measured per-object
# documents run 15-19KB, so this is an order of magnitude of headroom and only
# ever trips on something that has gone wrong upstream.
BCGW_CAPABILITIES_BYTE_LIMIT = 256 * 1024

# Read granularity for the capped read above: large enough not to loop per
# packet, small enough to notice the cap before much past it.
BCGW_READ_CHUNK_BYTES = 32 * 1024

# Wall clock a whole widening search may spend on the warehouse before it stops
# widening. The per-request timeout bounds one hop; this bounds the sequence, so
# a slow layer cannot hold a worker thread for a multiple of it.
#
# The budget is checked between hops, so the true ceiling is this plus the hop
# that crosses it plus the unfiltered fallback: 8 + 8 + 8 at the timeout above,
# which holds only because that timeout is enforced against the clock for the
# whole of a hop rather than per read. See `_read`.
# That has to stay under the gunicorn timeout the entrypoint sets, which does not
# fail one request - it kills the worker, taking every other request on the pod
# with it.
BCGW_SEARCH_BUDGET_SECONDS = 15

# How long a thread will wait on another thread's identical in-flight search
# before giving up its place in the queue. Sized to one upstream hop, so a
# waiter always outlasts a single warehouse call - the whole of a min-zoom
# lookup, and the common one or two hops of a nearest-feature search. Past that
# the answer is worth less than the thread: eight threads waiting out a search
# that runs its full budget is the pod serving nothing, sign-in included, which
# is the failure the thread pool exists to prevent. A thread that gives up says
# so rather than starting a second search - the stampede is what the lock is
# for, and the caller's retry will usually find the answer cached.
BCGW_SINGLE_FLIGHT_WAIT_SECONDS = BCGW_WFS_TIMEOUT_SECONDS

# Hops to the warehouse a single click's layers are identified on at once, and so
# the width of the metadata fan-out. What is rationed here is openmaps, not the
# CPU. Read from the same variable gunicorn does, so the fan-out of one click
# cannot outgrow the requests the pod will serve at the same time.
BCGW_METADATA_FANOUT = int(os.getenv('GUNICORN_THREADS', '8'))

# Connections kept open to the warehouse. A fresh connection per hop costs a TLS
# handshake to openmaps - measured at ~120ms, on every window of every search -
# so any fewer than the threads that use them and urllib3 discards the
# connections a busy moment opens, putting the handshake straight back.
#
# Two sets of threads share the one session: the worker's own, and the metadata
# pool they hand a click's layers to. This caps what is kept open, not what is in
# flight, so it is the sum rather than the larger of them.
BCGW_CONNECTION_POOL_SIZE = int(os.getenv('GUNICORN_THREADS', '8')) + BCGW_METADATA_FANOUT

# Scale denominator at map zoom 0, from OGC's 0.28mm reference pixel, halving
# with every zoom level. This is what turns a layer's published scale limit into
# a minzoom, and it is half of OGC's own 559,082,264: that figure spans a 256
# pixel world, MapLibre's zoom 0 spans 512, so a MapLibre layer at zoom z draws
# at the scale the 256 pixel scale set calls z+1.
#
# No cosine-of-latitude term. GeoServer takes the scale straight off the
# EPSG:3857 bounding box in projected metres, so the denominator it weighs
# against a layer's MaxScaleDenominator does not vary with latitude.
#
# Both halves of that are load bearing, and both were checked against openmaps
# rather than reasoned about: ADM_NR_DISTRICTS_SPG publishes 1:35,000,000 and
# draws from map zoom 3, where this gives 1:34,942,641, and comes back blank at
# zoom 2. Get either half wrong and the figures still look plausible - they land
# on the right zoom for about three layers in five - so a layer like that one is
# the only thing that tells you.
WMS_SCALE_DENOMINATOR_AT_MAP_ZOOM_ZERO = 559082264.028 / 2

# Ceiling for a derived minzoom, because MapLibre rejects a layer minzoom above
# this. A layer whose limit converts past it is one the widget can never draw,
# which is the honest answer rather than an error.
WMS_MAX_LAYER_MIN_ZOOM = 24

# How long a layer's drawing scale is worth remembering. It comes out of a
# published style, which is revised on the scale of months, so this leans long -
# it is the difference between one GetCapabilities per layer and one per press.
LAYER_MIN_ZOOM_CACHE_TTL_SECONDS = 7 * 24 * 60 * 60

# How long a layer's attribute schema is worth remembering. It changes when the
# warehouse table does, which is rarer still than its style.
LAYER_SCHEMA_CACHE_TTL_SECONDS = 7 * 24 * 60 * 60

# Bytes of a DescribeFeatureType answer this pod will carry. Measured ones run
# 2-5KB; past this something upstream has gone wrong.
BCGW_SCHEMA_BYTE_LIMIT = 64 * 1024

# Bytes of a published style this pod will carry. Measured ones run 3-250KB -
# they carry every rule for every scale - so this has headroom over the largest
# seen. Past it the feature simply has no name to show, which is a fallback the
# popup already has, so it is not worth treating as an outage.
BCGW_STYLE_BYTE_LIMIT = 512 * 1024

# How long a layer's label field is worth remembering. It comes out of the same
# published style as the drawing scale, and changes as rarely.
LAYER_LABEL_CACHE_TTL_SECONDS = 7 * 24 * 60 * 60

# Widest box, in degrees a side, a metadata click may ask about. The client
# sends a few pixels around the click, which is under half a degree even at the
# map's furthest-out zoom - so this only ever stops a box nobody clicked.
METADATA_MAX_SPAN_DEGREES = 2.0

# Layers one click may ask about. A click identifies against every applied
# layer at once, and the catalogue is large enough that a user can apply more
# than anyone would read - so this is the point past which the answer is not
# worth the warehouse traffic, not a guess at what is reasonable.
METADATA_MAX_LAYERS = 60

# Wall clock a whole click gets, across every layer it asks about. The fan-out
# is bounded by the connection pool, so a click over many layers runs in waves;
# this is what stops the last wave being answered long after the user has moved
# on. A layer still queued when it passes is reported as a failure the user can
# retry, which is a truer answer than a row that never resolves.
#
# Inside the 60 second gunicorn timeout the entrypoint sets, with room to spare
# for the hop that crosses it: past that gunicorn kills the worker rather than
# the request, taking every other request on the pod with it.
METADATA_BUDGET_SECONDS = 20

# How long a client's latest click number is worth remembering. Long enough to
# outlive the click it belongs to by a wide margin, short enough that a client
# that has gone away is forgotten. Nothing depends on it surviving: a missing
# entry means no click has been superseded, which is the safe reading.
METADATA_CLICK_TTL_SECONDS = 5 * 60

# A geometry column name, as it goes into a CQL filter. Read off the warehouse,
# not the caller, but checked all the same before it is spliced into one.
GEOMETRY_COLUMN_PATTERN = r'^[A-Za-z_][A-Za-z0-9_]*$'

# Favourites are a bookmark list, not layers drawn on the map
MAX_FAVOURITE_LAYERS = 200

# Favourites may be filed into folders. A folder holds no layer state of its
# own, so it is capped separately from the layers inside it.
MAX_FAVOURITE_FOLDERS = 50

# What an unnamed folder is called. The client shows this pre-selected when a
# folder is created, and a name that is blank or only whitespace falls back to it.
DEFAULT_FOLDER_NAME = 'Untitled folder'

# The longest a folder name may be, matching the column it is stored in.
MAX_FOLDER_NAME_LENGTH = 100

# The longest an imported layer's name and description may be, matching their
# columns.
MAX_USER_LAYER_NAME_LENGTH = 100
MAX_USER_LAYER_DESCRIPTION_LENGTH = 1000

# What an imported layer was read from, as the widget names it.
USER_LAYER_SOURCE_FORMATS = ('GeoJSON', 'KML', 'Shapefile')

# The widget's one-word summary of a layer's geometry.
USER_LAYER_GEOMETRY_TYPES = ('Point', 'Line', 'Polygon', 'Mixed')

# BC Albers, which imported features are stored in so lengths and areas are
# measured in metres the way the rest of the province's data is.
USER_LAYER_STORAGE_SRID = 3005

# The largest imported layer, in features. Every feature is one insert and one
# row streamed back to the map, so this is what bounds how long an import holds
# a worker thread.
MAX_USER_LAYER_FEATURES = 50_000

# Bytes of GeoJSON an import may unpack to. The upload itself is capped by
# MAX_CONTENT_LENGTH, but it arrives gzipped, so this is what stops a small
# upload inflating without end.
MAX_USER_LAYER_GEOJSON_BYTES = 512 * 1024 * 1024

# Bytes of one feature's line. A detailed provincial polygon can run to a few
# megabytes; past this one feature would own the pod's memory.
MAX_USER_LAYER_FEATURE_BYTES = 16 * 1024 * 1024

# Bytes of one feature's attributes, once serialised.
MAX_USER_LAYER_PROPERTIES_BYTES = 64 * 1024

# Features are inserted in batches, closed at whichever limit comes first: the
# row count keeps round trips down, the byte count keeps a batch of large
# polygons from holding hundreds of megabytes at once.
USER_LAYER_INSERT_BATCH_ROWS = 1000
USER_LAYER_INSERT_BATCH_BYTES = 4 * 1024 * 1024

# Decimal places of the coordinates sent back to the map - about 10cm.
USER_LAYER_OUTPUT_PRECISION = 6

# Rows fetched from the database at a time while features stream back.
USER_LAYER_STREAM_BATCH_ROWS = 500

# Bytes gathered before a piece of the features response is written, so a large
# layer goes out in a few hundred writes rather than one per feature.
USER_LAYER_STREAM_CHUNK_BYTES = 64 * 1024

# EPIC.Track's API, per call. /works is the slow one: it serialises every active
# work with its project.
EPIC_TRACK_TIMEOUT_SECONDS = 20

# How stale the project dots may be, and so how often Track is asked: two calls
# per pod per period, whatever the number of users.
EPIC_TRACK_PROJECTS_CACHE_TTL_SECONDS = 5 * 60

# A request waiting on another thread's refresh gives up after this, falling back
# to the last list it had. Covers the token and both Track calls.
EPIC_TRACK_REFRESH_WAIT_SECONDS = 3 * EPIC_TRACK_TIMEOUT_SECONDS

# The service account token is dropped this long before Keycloak says it expires.
EPIC_TRACK_TOKEN_EXPIRY_MARGIN_SECONDS = 30

# Track revises its project types and regions rarely, and caches them for a day
# at its own end, so the filter menus are worth holding far longer than the
# projects counted inside them.
EPIC_TRACK_CODE_TABLE_CACHE_TTL_SECONDS = 24 * 60 * 60

# What's here: features listed per layer. The match count can be higher.
WHATS_HERE_MAX_FEATURES = 100

# Selected features one query may carry.
WHATS_HERE_MAX_SELECTION = 200

# Longest selection outline sent to the warehouse before simplifying further.
WHATS_HERE_MAX_OUTLINE_CHARS = 50_000

# Simplification tolerances in metres (EPSG:3857), tried in order until the outline fits.
# Capped at 100 (50-65 m on the ground in BC) so warehouse results stay close to the exact PIP and imported ones.
WHATS_HERE_SIMPLIFY_METRES = (0, 10, 50, 100)

# Bytes of one layer's What's here answer, attributes only.
BCGW_WHATS_HERE_BYTE_LIMIT = 1024 * 1024

# Bytes read to measure one feature's bounds.
BCGW_BOUNDS_BYTE_LIMIT = 2 * 1024 * 1024

# A WFS feature id: the object name, a dot, a number.
BCGW_FEATURE_ID_PATTERN = r'^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*\.[0-9]+$'

# The proxy account's Oracle connections, per pod: the number BCGW was asked for.
BCGW_DB_MAX_CONNECTIONS = 3

# How long a request waits for one of them, and for one round trip on it.
BCGW_DB_WAIT_MS = 5_000
BCGW_DB_CALL_TIMEOUT_MS = 8_000

BCGW_DB_CONNECT_TIMEOUT_SECONDS = 5
BCGW_DB_IDLE_SECONDS = 300

# Simplification of a selection before it is sent to Oracle, in metres.
LIVE_OUTLINE_SIMPLIFY_METRES = 10

# Degrees around BC_EXTENT beyond which a live tile is empty without asking.
LIVE_EXTENT_MARGIN_DEGREES = 5

# How long a live layer's tiles may be held in Redis, and its simplified province in Redis or map-api's
# memory, from the BCGW read: the most BCGW agreed to, 2026-12-17. The browser holds none.
LIVE_CACHE_SECONDS = 10 * 60

# How long one Redis call may take before the cache is skipped.
LIVE_CACHE_TIMEOUT_SECONDS = 0.5

# Simplification of the province-wide copy below zoom 10, in metres in BC Albers:
# the hosted copy's 250 in EPSG:3857, on the ground at 54N.
LIVE_PROVINCE_SIMPLIFY_METRES = 150

# Areas read and simplified at a time when building that copy: about 30 MB at the peak, measured.
LIVE_BATCH_AREAS = 10

# How long before that copy expires it is rebuilt in the background, while zoomed-out tiles are asked for.
LIVE_REFRESH_AHEAD_SECONDS = 2 * 60

# How long a zoomed-out tile waits on another's build of that copy before answering 503, about three
# builds. A cap per tile, not on the queue: while BCGW stays slow, each waiting tile holds a thread this long.
LIVE_BUILD_WAIT_SECONDS = 10

# After a failed build, zoomed-out tiles answer 503 this long rather than each wait out BCGW again.
LIVE_RETRY_SECONDS = 30

# Full-detail live tiles built at once, per pod: each holds whole areas, several MB a tile over north-central
# BC, and eight at once overran test's 512 MiB (2026-12-22). Leaves one BCGW connection for searches.
LIVE_TILE_READS = 2

# How long a full-detail live tile waits for one of those before answering 503.
LIVE_TILE_WAIT_SECONDS = 10
