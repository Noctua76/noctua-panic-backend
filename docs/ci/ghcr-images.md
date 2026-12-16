# Verified Docker images for Backend CI

The two external images in `.github/ci-images.lock.json` are the Docker Official Images used by the last successful Backend CI on the approved baseline. The lock records the official index, the exact `linux/amd64` manifest, the config digest, the version and the GHCR path.

| CI jobs | Official source | Private mirror |
| --- | --- | --- |
| `test` and five `shift-video-browser` variants | `docker.io/library/postgres:18` | `ghcr.io/noctua76/aegis-link-ci-postgres` |
| `runtime-image` | `docker.io/library/node:20.20.2-bookworm-slim` | `ghcr.io/noctua76/aegis-link-ci-node` |

The history rehearsal targets start from `aegis-questionnaire-review`, which is built and consumed in the same runner. The Dockerfiles use the runner's bundled frontend. Node setup, the LiveKit binary and apt or npm packages follow their existing paths.

Regular CI reads packages using its repository-scoped `GITHUB_TOKEN` with `packages: read`. It uses fully qualified digests and keeps the existing PostgreSQL health check and browser matrix. Only the dedicated publishing workflow requests `packages: write`. The two packages should inherit access from this repository and stay private.

The runtime job streams a CI-only copy of the root Dockerfile into the builder. The helper verifies the existing Node tag in the first `FROM` line and substitutes the pinned GHCR reference. All remaining Dockerfile bytes, the normal build context and the two offline rehearsal targets are preserved. Railway and the normal production Dockerfile continue to use their existing paths.

## Updating the lock

1. Check the planned image versions against the supported Node and PostgreSQL versions and review the upstream changes and the CI impact. Capture the official Docker Hub index and the exact `linux/amd64` child and config digests. Check the version in the config, then propose these values in `.github/ci-images.lock.json`.
2. Keep publication separate from untrusted pull request execution. Use the reviewed publisher with the candidate lock on a dedicated, maintainer-controlled publishing ref for pre-merge validation. The regular manual publisher runs from the reviewed default branch after integration. The bootstrap uses the same publisher logic with a single explicitly scoped push trigger.
3. The publisher checks the official index and selected platform, stages both images from their immutable official references, and hashes the manifest, config and every layer before any GHCR write. It publishes only to the two fixed package names under full digest-derived tags. It pulls each published digest back and checks the same bytes. With an unavailable or mismatched source, keep the current lock and the existing published versions.
4. Update the two PostgreSQL service references in `.github/workflows/backend-tests.yml` to the verified digest. The Node runtime reference is taken directly from the lock. The helper rejects a different service digest or an unexpected first `FROM` before building. Run the full Backend CI, and include the official and mirror digests and the publication and CI run URLs in the review.
5. Keep previously accepted digest versions available. A rollback is a reviewed lock and CI reference change back to an already verified digest.
