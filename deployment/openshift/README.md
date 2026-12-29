# OpenShift resources outside the charts

Everything in `deployment/charts` is safe to publish. Anything with a real credential in it is
created directly in the namespace instead and referenced by name, because **this repo is
public**. The files here are templates with placeholders, the same pattern EPIC.engage uses in
its `openshift/*.secret.yml`.

## Where each secret comes from

| Secret | Created by | Holds |
|---|---|---|
| `map-api-secrets` | **you, by hand** - see below | `SECRET_KEY`, `EPIC_TRACK_CLIENT_SECRET` |
| `map-ingest-s3` | **you, by hand** - see below; prod reads `epic-s3` instead | `S3_BUCKET`, `S3_HOST`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` |
| `map-bcgw` | **you, by hand** - see below, only for live BCGW layers | `BCGW_DB_HOST`, `BCGW_DB_PORT`, `BCGW_DB_SERVICE`, `BCGW_DB_USERNAME`, `BCGW_DB_PASSWORD` |
| `map-db-pguser-map-db` | the Crunchy operator, on install | `user`, `password`, `dbname`, `host`, `port`, `uri` |
| `map-redis` | the `map-redis` chart, on first install | `REDIS_PASSWORD`, `REDIS_URL` |

Only the first three are values a human has to know. The other two are generated in the cluster on
install and never pass through git, a values file, or a CI log - which is why neither chart
takes a password as a value.

`map-api`'s chart pulls these in with `envFrom` - all but `map-ingest-s3` into the
Deployment, and `map-ingest-s3` into the ingest CronJob - so adding a key to a secret reaches
the workload that reads it on the next rollout, with no chart change.

## Creating `map-api-secrets`

Once per namespace, before the first `map-api` install:

    oc project c8b80a-dev
    oc create secret generic map-api-secrets \
      --from-literal=SECRET_KEY="$(openssl rand -hex 32)"

Use a different value in each of dev, test and prod. To rotate it, replace the secret and roll
the deployment - a running pod holds the old value until it restarts:

    oc create secret generic map-api-secrets \
      --from-literal=SECRET_KEY="$(openssl rand -hex 32)" \
      --dry-run=client -o yaml | oc replace -f -
    oc rollout restart deployment/map-api

### Adding the EPIC.Track client secret

The secret of the `epic-map-api` Keycloak client that map-api reads EPIC.Track with (see
`claude-docs/06_epic-track-projects.md`). Added to the existing secret, per environment:

    oc set data secret/map-api-secrets EPIC_TRACK_CLIENT_SECRET='<client secret from Keycloak>'
    oc rollout restart deployment/map-api

### Granting restricted layers

Each restricted layer names who may see it in `LOCAL_LAYERS` (`viewers` in
`map-api/src/map_api/services/local_layer_service/__init__.py`), and map-api reads that against
the user's token. PIP is open to every IDIR user. A layer limited to named people names a Keycloak
group under `/MAP_LAYERS`, such as `/MAP_LAYERS/FN_TERRITORIAL_WS_ZONES`. Everyone else gets a 404.

Membership is managed in the Keycloak admin console, in each environment's `eao-epic` realm:

1. Create the group once per realm: a top-level `MAP_LAYERS` group, and the layer's group under it,
   named exactly as in `viewers`. Keep it out of any app's group (`/TRACK`, `/CENTRE`, ...): Centre
   replaces a user's other subgroups of an app when it grants a role there.
2. Add or remove people under the group's Members tab. A change reaches map-api at the user's next
   token refresh, within minutes, with no restart.

The GUID list that stood in for this is no longer read. Remove it where it is still set:

    oc set data secret/map-api-secrets RESTRICTED_LAYER_USERS-

## Creating `map-bcgw`

Only where `showPipLayer` is true: PIP is read live from the BCGW with the read-only proxy account
this holds. Use the matching database in each environment: Delivery in dev, Test in test,
Production in prod.
This prompts for the password, so it stays out of your shell history:

    read -rsp 'Proxy password: ' BCGW_PW && echo
    oc create secret generic map-bcgw -n c8b80a-dev \
      --from-literal=BCGW_DB_HOST='<host>' \
      --from-literal=BCGW_DB_PORT=1521 \
      --from-literal=BCGW_DB_SERVICE='<service name>' \
      --from-literal=BCGW_DB_USERNAME='<proxy account>' \
      --from-literal=BCGW_DB_PASSWORD="$BCGW_PW"
    unset BCGW_PW

Then set `showPipLayer: true` and upgrade the chart. Without the secret, PIP answers 503. It sits
behind the same Track-role gate as the rest of the API, and is open to every IDIR user past it
(see "Granting restricted layers"). It draws from zoom 6. Its tiles are held in `map-redis` for 10 minutes, the most BCGW
agreed to, and never by the browser. Zooms 6 to 9 are cut from a simplified copy of the province,
held in `map-redis` and in map-api's memory, each no longer than 10 minutes from its read, and rebuilt
in the background while anyone is zoomed out. Without `map-redis`, zoom 10 and up are read live every
time and zooms 6 to 9 are built in memory once per 10 minutes. From zoom 10 each tile reads its areas whole,
several MB over north-central BC, so a pod builds two at a time and the rest wait; one that waits 10 s
answers 503. Its colours come from the ingest's
`pip` job, which loads only the `.lyrx`, so leave that running.

## Creating `map-ingest-s3`

Once per namespace, before setting `ingest.enabled: true` for that environment. EAO's GIS team
supplies the bucket, host and keys; the object *keys* are not here - they are fixed per layer in
`map-api/src/map_api/services/local_layer_service/ingest_spec.py`, so moving a delivery is a
reviewed change rather than an environment variable.

From the values already in `map-api/.env`, which is the form to prefer - nothing is retyped
and nothing is left to a placeholder:

    oc create secret generic map-ingest-s3 -n c8b80a-dev \
      --from-env-file=<(grep '^S3_' map-api/.env)

Check it before trusting it. `--dry-run=client -o yaml` prints the manifest without creating
anything, and is worth reading once:

    oc create secret generic map-ingest-s3 -n c8b80a-dev \
      --from-env-file=<(grep '^S3_' map-api/.env) --dry-run=client -o yaml

For an environment whose credentials are not in a local `.env` - test, say, with its own key -
the keys go in one at a time. The angle brackets are deliberate: bash reads them as a
redirection and fails immediately, which is better than what the obvious `...` placeholder does.
That pastes as the literal string `...`, and a secret holding it produces a client that cannot
be built at all:

    oc create secret generic map-ingest-s3 -n c8b80a-dev \
      --from-literal=S3_BUCKET=<BUCKET_NAME> \
      --from-literal=S3_HOST=<OBJECT_STORE_HOST> \
      --from-literal=S3_REGION=us-east-1 \
      --from-literal=S3_ACCESS_KEY_ID=<ACCESS_KEY> \
      --from-literal=S3_SECRET_ACCESS_KEY=<SECRET_KEY>

`S3_HOST` is a hostname with no scheme; `config.s3_endpoint` assumes https. To rotate, replace
rather than create:

    oc create secret generic map-ingest-s3 -n c8b80a-dev \
      --from-env-file=<(grep '^S3_' map-api/.env) \
      --dry-run=client -o yaml | oc replace -f -

No rollout is needed - nothing holds these open, and the next scheduled Job reads the new values.

`S3_BUCKET` and `S3_HOST` are not credentials, and the rule below says non-secret configuration
belongs in a values file. They are here anyway, deliberately: those files are public, and this
keeps one object to create and one to rotate.

Because the bucket is in the secret rather than the chart, each namespace can read a different
one with no chart change - so dev and test do not have to share a delivery, and asking the
storage team for a per-environment key costs nothing here.

As it stands **dev and test read the same bucket with the same key, and prod has its own**: the
bucket EPIC.document uses, read through its `epic-s3` secret (`ingest.s3.secret` in
`values.prod.yaml`), so prod has no `map-ingest-s3`. So a
new delivery is uploaded once and both lower environments pick it up on their next run, and
test's secret is a copy of dev's rather than something to retype:

    oc get secret map-ingest-s3 -n c8b80a-dev -o json \
      | jq 'del(.metadata.namespace, .metadata.resourceVersion, .metadata.uid,
                .metadata.creationTimestamp, .metadata.managedFields)' \
      | oc apply -n c8b80a-test -f -

Copying beats retyping for a second reason: the values are already encoded correctly. A secret
hand-edited in the console's YAML view needs its values base64-encoded, because that view shows
`data:`, while the templates here use `stringData:` and take plaintext. Mixing the two gives a
value encoded twice, which reads as present but decodes to nothing usable.

## Turning the ingest on in a namespace

Four things, in this order. The ordering is the part that bites: the CronJob reads tables that
the migration creates, and the migration runs in the API's own pre-hook.

**1. `c8b80a-tools`, once for the whole cluster.** The ingest image needs an ImageStream:

    helm upgrade --install map-api-ingest-bc charts/map-api-ingest.bc -n c8b80a-tools

Pushing to the integrated registry would auto-create the stream, but `deploy.yml` tags istags by
name and every other image here has a chart, so this keeps the convention. **No RBAC to add** -
`image-puller.rolebinding.yml` binds `system:image-puller` on the whole `c8b80a-tools` namespace
for the dev, test and prod default service accounts, which already covers a new stream.

**2. Deploy `map-api` itself from a build that includes the ingest work.** The Deployment's
`pre-hook` initContainer runs `flask db upgrade`, which is what creates the `cache` schema,
`cache.eao_project_data`, `cache.local_layer_loads` and `cache.local_layer_styles`. A CronJob that runs before that exits 2 on a missing table -
correctly, but confusingly.

**3. Create `map-ingest-s3`** in that namespace, as above.

**4. Check the pod will schedule, then enable it.** `ingest.enabled` is `false` in `values.yaml`
and `true` in each environment's values file. For a new environment, add to its values file:

    ingest:
      enabled: true

The image tag follows `image.tag`, so test runs `map-api-ingest:test` without naming it twice,
and `deploy.yml` tags that stream alongside the others. Without that line the tag never exists
and the CronJob's pods sit `ImagePullBackOff`.

**The chart is applied by hand.** Nothing in `.github/workflows` runs helm: `api-cd.yml` builds
and pushes both images and restarts the Deployment, and `deploy.yml` moves tags and restarts.
Neither creates or updates a CronJob, so a change to `ingest.layers` or to `ingest.enabled`
reaches a namespace only when somebody runs:

    helm upgrade --install map-api charts/map-api -f charts/map-api/values.<env>.yaml -n c8b80a-<env>

**Renaming a CronJob deletes the old one and its history.** The layer-per-CronJob change replaced
`map-api-ingest` with `map-api-ingest-<layer>`, so the upgrade that introduces it removes the old
object - and with it the retained Failed Jobs that are this pipeline's only alert
(`failedJobsHistoryLimit: 10`, no TTL, deliberately). Read anything you care about first.

**The footprints need EPIC.Track.** The project dots come from `/projects`, and the EAO
footprints are filtered to the projects those dots are drawn for - so with `epicTrack.apiUrl`
empty the layer loads, serves tiles, and draws nothing. Each environment's values file sets it.
That namespace also needs `EPIC_TRACK_CLIENT_SECRET` in `map-api-secrets`.

Also confirm the cluster is **OCP 4.14 or newer** (`oc version`). The CronJob sets
`timeZone: Etc/UTC`, which needs Kubernetes 1.27+; on anything older set `ingest.timeZone: ""`.
The schedule means the same thing either way, because the control plane runs UTC.

## The ingest CronJob

`map-api`'s chart creates one CronJob per entry in `ingest.layers` when `ingest.enabled` is true,
each named `map-api-ingest-<layer>` after the `INGEST_SPECS` key it loads, and
each on its own schedule. They are staggered because they share a database and an object-store
secret. Adding a hosted layer means an entry there; it does not mean a new template. It runs a **second image**, `map-api-ingest`, built from `map-api/Dockerfile.ingest` because
the load needs GDAL and the API pod has no use for it. `.github/workflows/api-cd.yml` builds and
pushes both with `docker build`; `charts/map-api-ingest.bc` declares only the ImageStream, with
no BuildConfig, because OpenShift's build system is not in the path for this image.

    oc get cronjob -l app=map-api-ingest -n c8b80a-dev
    oc get jobs -l app=map-api-ingest -n c8b80a-dev
    oc create job --from=cronjob/map-api-ingest-eao ingest-eao-manual-1 -n c8b80a-dev   # run one layer now
    oc logs -f job/ingest-eao-manual-1 -n c8b80a-dev

It is built to fail visibly rather than quietly: one attempt, no retries, and finished Jobs are
kept rather than expired, so a **Failed** Job in the namespace is the alert. Exit 1 means an
extract was refused and the previous layer is still being served - look at the file. Exit 2 means
the ingest could not run - look at us. Every attempt, including both of those, writes a row:

    select status, source_name, area_count, loaded_date, notes
    from cache.local_layer_loads order by loaded_date desc limit 5;

Before enabling it in a new namespace, check the pod will schedule - a Pending Job is only
"loud" an hour later, when its deadline expires:

    oc describe quota -n c8b80a-dev

## Image pulling

`map-api` and `map-web` are Deployments that name the image by its full registry path
(`image-registry.openshift-image-registry.svc:5000/c8b80a-tools/map-api:latest` in dev), so the `default`
service account in each environment namespace needs to be able to pull from `-tools`. Apply
`image-puller.rolebinding.yml` once, in the tools namespace:

    oc apply -f image-puller.rolebinding.yml -n c8b80a-tools

## Migrating off DeploymentConfigs

`map-api` and `map-web` were DeploymentConfigs until this change. In any namespace where the
old objects already exist, delete them before installing the charts - otherwise both a DC and a
Deployment manage pods for the same Service and you get two sets:

    oc delete dc/map-api dc/map-web -n c8b80a-dev

A DeploymentConfig rolled itself when its ImageStream tag moved. A Deployment does not, and the
chart's image reference does not change when a tag is re-pushed, so CI now ends with an explicit
`oc rollout restart deployment/<name>` - see `.github/workflows/`.

## Non-secret configuration

Everything that is not a credential lives in the charts' per-environment values files
(`values.dev.yaml`, `values.test.yaml`, `values.prod.yaml`) and renders into a ConfigMap:
CORS origins, allowed Keycloak client ids, the required group, issuer and well-known URLs.
Those are safe to read, review in a PR, and diff between environments - keep them there rather
than in a secret.
