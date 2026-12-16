# Verified Docker images for Backend CI

The two external images in `.github/ci-images.lock.json` are the Docker Official Images used by the last successful Backend CI on the approved baseline. The lock records the official index, the exact `linux/amd64` manifest, the config digest, the version and the GHCR path.

| CI jobs | Official source | GHCR mirror |
| --- | --- | --- |
| `test` and five `shift-video-browser` variants | `docker.io/library/postgres:18` | `ghcr.io/noctua76/aegis-link-ci-postgres` |
| `runtime-image` | `docker.io/library/node:20.20.2-bookworm-slim` | `ghcr.io/noctua76/aegis-link-ci-node` |

The history rehearsal targets start from `aegis-questionnaire-review`, which is built and consumed in the same runner. The Dockerfiles use the runner's bundled frontend. Node setup, the LiveKit binary and apt or npm packages follow their existing paths.

The mirrors contain public Docker Official Image bytes. Regular CI pulls both packages without GitHub package credentials and pins both by digest. It keeps the existing PostgreSQL health check and browser matrix. Only the dedicated publishing job requests `packages: write`.

The runtime job streams a CI-only copy of the root Dockerfile into the builder. The helper verifies the existing Node tag in the first `FROM` line and substitutes the pinned GHCR reference. All remaining Dockerfile bytes, the normal build context and the two offline rehearsal targets are preserved. Railway and the normal production Dockerfile continue to use their existing paths.

## Updating the lock

1. Check the planned image versions against the supported Node and PostgreSQL versions and review the upstream changes and the CI impact. Capture the official Docker Hub index and the exact `linux/amd64` child and config digests. Check the version in the config, then propose these values in `.github/ci-images.lock.json`.
2. Before merge, follow the temporary publication procedure below. The regular `Publish Verified CI Images` workflow accepts manual runs on `main` only and publishes an already integrated lock.
3. Update the two PostgreSQL service references in `.github/workflows/backend-tests.yml` to the verified digest. The Node runtime reference is taken directly from the lock. The helper rejects a different service digest or an unexpected first `FROM` before building. Run the full Backend CI on the candidate and record the official and mirror digests, the trusted publishing commit, the publication run and the CI run in the review.
4. Keep previously accepted digest versions available. A rollback is a reviewed lock and CI reference change back to an already verified digest.

## Publishing a candidate before merge

1. A maintainer starts from a known reviewed commit on the repository's `main`, reserves a fresh publishing branch that only trusted maintainers can write to, and confirms that the branch has no pending changes. Copy only the reviewed `.github/ci-images.lock.json` as data into the publication commit. Keep the workflow, verification script and checkout action from the trusted base. Never check out a PR ref or run scripts supplied by a PR in the publishing job.
2. On that temporary branch, adapt a copy of `ci-image-mirror.yml` to run for one push on the exact branch name. Set `on.push.branches` to that name and require all of `github.event_name == 'push'`, `github.repository == 'Noctua76/noctua-panic-backend'` and `github.ref == 'refs/heads/<exact-publishing-branch>'` in the publishing job. Preserve the existing publication concurrency group. Keep workflow-level permissions empty and grant only `contents: read` and `packages: write` to the publishing job. Use that job's short-lived `GITHUB_TOKEN`. Review the complete publication diff before pushing. If write access to the ref cannot be restricted to trusted maintainers, pause and have the repository owner provide a restricted ref.
3. Verify that the run used the trusted publishing commit. The publisher stages both immutable official images, checks the official index and exact platform and hashes the manifest, config and every layer before a GHCR write. It writes only the two allowlisted packages under digest-derived tags. Require successful anonymous readback and matching manifest, config and layer checks for both images before using either candidate digest. If retrieval or verification fails, keep the accepted lock and its existing mirrors.
4. Retire the temporary push trigger after the run. Keep the publication commit and run URL for review. Keep the canonical publisher gated to manual runs on `main` and keep regular PR CI limited to `contents: read`. Publication must never be enabled for `pull_request`, `pull_request_target` or runs sourced from untrusted PR artifacts.
