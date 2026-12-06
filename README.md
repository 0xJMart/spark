# Spark

Daily creative practice app: pre-flight checklist, if-then plan, constraint roll, short timed session, output log, idea log, weekly review.
Spec and rationale: Obsidian vault `Projects/GameDev/Spark-Spec.md`.

- Live: https://home.joe-cloud.com/spark/ (Keycloak SSO through the homepage oauth2-proxy; the app itself has no auth)
- Deploy: push to `main` → GitHub Actions builds `ghcr.io/0xjmart/spark:main-<run>-<sha>` (arm64) → Flux image automation bumps `cluster/apps/spark/web.yaml` in 0xJMart/Homelab.

## Run locally

```sh
node server.js            # http://localhost:8080/spark/ , DB in ./data/spark.db
BASE_PATH= node server.js # serve at / instead
```

Node 22.13+ (uses the built-in `node:sqlite`). No npm install.

## Backup

`node server.js backup /tmp/spark.db` writes a consistent copy (`VACUUM INTO`). The homelab nightly backup job runs this in the pod.
