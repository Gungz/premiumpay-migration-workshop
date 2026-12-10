# Attendee setup (before the workshop day)

You work hands-on on your own laptop against your own free-tier clusters. Everything you need is in this repository; the instructor hands out the git URL on registration. Budget about 45 minutes, ideally the day before.

## 1. Install

| Tool | Check | Notes |
|---|---|---|
| Node.js 22.6+ | `node --version` | everything runs on it |
| git | `git --version` | you need it to clone and use the checkpoint branches |
| mongosh | `mongosh --version` | Atlas labs |
| Atlas CLI | `atlas --version` | `atlas auth login` before the day |
| Couchbase CLI tools 8.0.x | `cbexport --version` | separate from the server: [Connect > Import & Export Tools](https://docs.couchbase.com/cloud/connect/cli-import-export.html), put `bin` on your PATH |
| curl, dig | — | preflight |

## 2. Get the code

```bash
git clone https://github.com/Gungz/premiumpay-migration-workshop
cd premiumpay-migration-workshop
(cd data-generator && npm install)      # couchbase SDK
(cd node-ts && npm install)             # couchbase SDK + mongodb driver
(cd migration-toolkit && npm install)   # couchbase SDK + mongodb driver + kafkajs
```

The `couchbase` package downloads a native binary: if `npm install` errors, fix it before the day.

Offline baseline — all 132 tests must pass:

```bash
(cd data-generator && npm test)      # 12
(cd node-ts && npm test)             # 65
(cd node-ts && npm run test:contract)  # 12 (memory backend)
(cd migration-toolkit && npm test)   # 33
(cd workshop-ui && npm test)         # 22
```

## 3. Cluster accounts (one set per attendee — labs drop and rewrite data, so clusters are never shared)

**MongoDB Atlas:** the instructor may have pre-created your cluster — if you received an `atlas-seat-<n>.env` file, drop it into `infra/env/`, skip the creation below, and only add your IP to the access list (`atlas accessLists create --currentIp`). Otherwise create it yourself:

**Couchbase Capella (free tier, Server 8.0):**

1. Create an organization + free-tier operational cluster (new free tiers run 8.0). Turn it on.
2. Create a bucket named `premiumpay` (name + memory quota are the only free-tier settings).
3. Create a **database credential** with read/write on `premiumpay`, all scopes. Note user and password.
4. Add your current public IP under **Allowed IPs**.
5. Save the cluster CA certificate (**Settings > Security Certificate**) as `~/premiumpay/capella-ca.pem`.
6. Copy the connection string from **Connect**: `couchbases://cb.<id>.cloud.couchbase.com`.

**MongoDB Atlas (M10):**

```bash
atlas auth login
atlas clusters create premiumpay-test --provider AWS --region AP_SOUTHEAST_1 --tier M10 --mdbVersion 8.0 --watch
atlas dbusers create readWriteAnyDatabase --username premiumpay --password '<choose-a-password>'
atlas accessLists create --currentIp
atlas clusters connectionStrings describe premiumpay-test
```

Keep the cluster running overnight before the workshop only if you resume it in the morning (search indexing needs a few minutes after a resume). The instructor will tell you whether to create it in advance or at the start of Lab 2.

## 4. Profiles

```bash
cp infra/env/capella.env.example infra/env/capella.env
cp infra/env/atlas.env.example  infra/env/atlas.env
```

Fill in your own connection details from step 3. Quote values containing `& $ ! #` or spaces in single quotes. These files hold secrets: never commit them, never share them.

## 5. Morning preflight (5 minutes, at the venue)

```bash
export REPO="$(pwd)"; load_env() { set -a; source "$REPO/infra/env/$1.env"; set +a; }
load_env capella
curl -sS --cacert "$CB_CACERT" -u "$CB_USERNAME:$CB_PASSWORD" "https://$CB_HOST:18093/query/service" \
  --data-urlencode 'statement=SELECT RAW ds_version()'    # "status": "success"
load_env atlas
mongosh "$MONGODB_URI" --quiet --eval 'print(db.runCommand({ ping: 1 }).ok, db.version())'   # 1 8.0.x
```

If the hotel/office network blocks either connection, tell the instructor (that is decision gate 4).

## 6. Checkpoint branches

The repo has `lab-N-start` and `lab-N-solution` branches (N = 1–6). If you fall behind at the start of a lab: `git checkout lab-N-start`. To compare your work with the expected end state: `git diff lab-N-solution` or read the branch. Ask the instructor before the day if you want a walkthrough of the branch layout.
