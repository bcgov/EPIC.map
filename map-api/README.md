# MAP-API

The EPIC.map Python Flask API application.

## Getting Started

### Development Environment
* Install the following:
    - [Python](https://www.python.org/)
    - [Docker](https://www.docker.com/)
    - [Docker-Compose](https://docs.docker.com/compose/install/)
* Install Dependencies
    - Run `make setup` in the root of the project (map-api)
* Start the backing services
    - Run `docker-compose up` in the root of the project (map-api). This brings up PostGIS
      (`map-api-db` and `map-api-db-test`), redis (`map-redis`) and a local Keycloak.

## Environment Variables

The development scripts for this application allow customization via an environment file in the root directory called `.env`. See an example of the environment variables that can be overridden in `sample.env`.

## Authentication

Every route under `/api` requires an IDIR access token issued by the shared EAO
realm on the BC Gov login proxy. Requests without one are rejected before any
handler runs; `/ops` health probes are deliberately left open.

Four things gate a request, in order:

1. **The token is verified** - signature, issuer and expiry - against the
   realm's JWKS. Always on.
2. **The issuing client is on the allowlist.** This API backs several EPIC
   applications, each with its own Keycloak client in the shared realm, and in
   that realm they all receive `aud: "account"` - so one audience string cannot
   describe who may call. `ALLOWED_CLIENT_IDS` is checked against the `azp`
   claim instead, on the already-verified payload. `aud` is not read: Keycloak
   lists there every client the user holds a role in. An unlisted client is
   a 401. An empty allowlist denies everything, deliberately: a misconfigured
   deployment should stop serving rather than accept any client in a shared
   realm. See `MultiClientJwtManager` in `auth.py` and `is_allowed_client` in
   `utils/token.py`.
3. **A role in an allowed app.** Any IDIR user can get a token from the realm;
   each EPIC app turns non-members away itself. The token's `groups` must hold a
   role under one of `ALLOWED_APP_GROUPS`, currently only `TRACK` (e.g.
   `/TRACK/VIEWER`), the same check Track makes. `/TRACK/NO_ROLE` grants
   nothing. Anything else is a 403. See `has_app_access` in `utils/token.py`.
   A restricted layer then checks its own rule, `viewers` in `LOCAL_LAYERS`:
   any IDIR user, or a Keycloak group under `/MAP_LAYERS`. Everyone else gets a
   404. See `LayerAccessService` and `deployment/openshift/README.md`.
4. **Client roles**, where an endpoint asks for them with
   `@auth.has_one_of_roles([...])`. Roles are read from `resource_access`, not
   from the realm, so a role granted by another EPIC application does not carry
   over.

`GET /api/users/me` returns the signed-in user and their permissions. The first
call creates their local `staff_users` row, so a user does not have to be seeded
by an administrator before they can sign in - Keycloak decides who gets in, and
that row is a profile, not an allowlist.

### Current state: client roles are not enforced

- **Every allowed client must put `groups` in its access token**, as full paths
  (Group Membership mapper, "Full group path" on). Without it every caller from
  that client is a 403.
- **No endpoint asks for a role.** Every signed-in user is reported with the
  `User` permission, from `DEFAULT_PERMISSIONS` in `utils/constant.py`, whether
  or not their token carries a client role. Any role the token *does* carry is
  added on top, so turning roles on later is a matter of emptying
  `DEFAULT_PERMISSIONS` and putting `@auth.has_one_of_roles([...])` back on the
  endpoints that need it.

The relevant settings are `JWT_OIDC_*`, `ALLOWED_CLIENT_IDS` and
`ALLOWED_APP_GROUPS` in `sample.env`. When another EPIC application starts
embedding the map, add its Keycloak client id (the `azp` its tokens carry) to
`ALLOWED_CLIENT_IDS` and its top-level group to `ALLOWED_APP_GROUPS`. An unset
`ALLOWED_CLIENT_IDS` refuses every token. `JWT_OIDC_AUDIENCE` is not checked, and
`JWT_OIDC_CLIENT_ID` no longer decides who may call.

Requests that reach a handler are recorded by `AuditService` — auth guid, IDIR
username, the calling application from `azp`, method, path and status, plus
`restricted_layers`: every restricted layer the request reached, so a Select area
search that read PIP is found by the same query as a PIP tile. The table is
append-only; rows are never updated or deleted.

## Commands

### Development

The following commands support various development scenarios and needs.
Before running the following commands run `. venv/bin/activate` to enter into the virtual env.


> `make run`
>
> Runs the database migrations, then the application, on port 5000.
> Open [http://localhost:5000/api](http://localhost:5000/api) for the Swagger UI.
> Note that this does **not** reload on edit — use `make debug` for that.

> `make debug`
>
> Same, with Flask's reloader on. Migrations are deliberately skipped, so the
> server still starts when Postgres is down.

> `make db`
>
> Runs `flask db upgrade` on its own. `make db-migrate` creates a new migration,
> `make db-downgrade` steps back one.

> `make test`
>
> Runs the application unit tests.

> `make lint`
>
> Lints the application code (pylint and flake8). `make lintfix` applies autopep8.

The Swagger UI and `/swagger.json` are served only outside production-like
environments — see `DOCS_ENABLED` in `resources/__init__.py`.

## Loading hosted layers

EAO's project footprints are delivered as a GeoPackage, and `scripts/ingest_local_layer.py` loads
it into PostGIS. EAO's style is ours, in code.

PIP is read live from the BCGW with the proxy account (see `SHOW_PIP_LAYER` in `sample.env`), so
nothing of it is stored here but its colours. Those come from the `.lyrx` EAO delivers, and the
`pip` job loads that file alone.

There are two ways in, and past the download they are one code path, so what you rehearse
locally is what runs in the cluster.

> `make ingest-local-layer LAYER=eao SOURCE=...`, `make ingest-pip PIP_LYRX=...`
>
> Loads files that are already on your machine: what somebody emailed you.
> The `-dry-run` targets check them, report what would change, and roll back.

> `make ingest-local-layer-s3 LAYER=eao`, `make ingest-pip-s3`
>
> Fetches the delivery from object storage and loads that. No paths: which keys a layer is
> delivered as lives in `local_layer_service/ingest_spec.py`, so moving a delivery is a
> reviewed change rather than an environment variable. This is what the CronJob runs.
> The `-dry-run` targets are the same, rolled back.

Both refuse rather than overwrite. Staging, checking, replacing and storing the style happen in
one transaction, so a bad delivery leaves the previous one being served, untouched.

### What the exit code means

Nobody is watching a scheduled run, so the exit code is how it reports.

| Code | Meaning | What to do |
|---|---|---|
| 0 | Loaded, or the delivery was byte-for-byte what is already loaded | nothing |
| 1 | **Refused**: the delivery is bad (a short or malformed extract, one the selects cannot read, or a `.lyrx` that cannot be translated) and the previous one is still being served | look at the file, then re-export; if a column was renamed on purpose, update the select instead |
| 2 | **Could not run**: the delivery could not be fetched, GDAL could not read it, or the database would not answer | look at us |

Keeping 1 and 2 apart is most of the point: a refusal is the guard working, a failure is the
guard never having run. Every attempt, including both of those, writes one row:

    select status, source_name, area_count, loaded_date, notes
    from cache.local_layer_loads order by loaded_date desc limit 5;

### Configuration

`S3_BUCKET`, `S3_HOST`, `S3_REGION`, `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` in `.env`,
see `sample.env`. `S3_HOST` is a hostname with no scheme; https is assumed, so the local mock
below carries its own, `http://localhost:9090`. `S3_SERVICE` is read by nothing: botocore
supplies the SigV4 service name itself.

To rehearse the S3 path destructively, deleting or truncating an object to watch the guard
refuse, use the local mock rather than the shared bucket, which also holds Compliance and
Submit data:

    docker compose --profile s3 up -d s3mock

It sits behind a compose profile so it never starts with a plain `docker compose up`. See the
comment on that service in `docker-compose.yml` for the `.env` values and for the two things it
does not emulate: it ignores credentials, and it needs
`AWS_REQUEST_CHECKSUM_CALCULATION=when_required` for uploads over ~8MB.

### Why there are two images

GDAL is not a dependency of this repository, so on a laptop `ogr2ogr` runs from a pinned
container. A pod cannot start a container, so the scheduled ingest runs on an image built
**FROM that same pinned tag**: `Dockerfile.ingest`, built by `make build-ingest`. `INGEST_GDAL`
(or `--gdal`) picks between them and defaults to whichever is available; the ingest image sets
`local` so a broken `PATH` fails loudly instead of trying a `docker run` it cannot perform.

The tag is named once, as `GDAL_IMAGE` in `local_layer_service/ogr.py`, and a unit test reads
`Dockerfile.ingest`'s `FROM` line back and asserts they agree, since otherwise the load you rehearse
and the load the CronJob performs quietly stop being the same load.

For the CronJob itself, and the secret it needs, see
[`deployment/openshift/README.md`](../deployment/openshift/README.md).

## Debugging in the Editor

### Visual Studio Code

Ensure the latest version of [VS Code](https://code.visualstudio.com) is installed.

The repository's [`launch.json`](../.vscode/launch.json) already has a **Map API**
configuration that runs `map-api/wsgi.py`, so you can set breakpoints and debug
through the code from within the editor. 