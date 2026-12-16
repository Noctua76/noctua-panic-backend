"""Mirror and verify only the reviewed Docker Official Images used by Backend CI."""

import argparse
import hashlib
import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
LOCK = Path(__file__).with_name("ci-images.lock.json")
PLATFORM = {"os": "linux", "architecture": "amd64"}
OFFICIAL = {"node": "NODE_VERSION=", "postgres": "PG_VERSION="}
DIGEST = re.compile(r"sha256:[0-9a-f]{64}")
MANIFEST = "application/vnd.oci.image.manifest.v1+json"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def sha256(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


def read_lock():
    images = json.loads(LOCK.read_bytes())
    require(images["platform"] == "linux/amd64", "Unexpected CI image platform")
    entries = images["images"]
    require(entries.keys() == OFFICIAL.keys(), "Incorrect CI image inventory")
    for name, image in entries.items():
        require(image["source"] == f"docker.io/library/{name}", f"Unapproved source: {name}")
        require(image["destination"] == f"ghcr.io/noctua76/aegis-link-ci-{name}", f"Unapproved destination: {name}")
        require(image["versionEnv"].startswith(OFFICIAL[name]), f"Missing reviewed version: {name}")
        for field in ("sourceIndexDigest", "manifestDigest", "configDigest"):
            require(DIGEST.fullmatch(image[field]), f"Invalid {field}: {name}")
    return entries


def inspect_raw(reference, authfile):
    return subprocess.check_output(["skopeo", "inspect", "--authfile", str(authfile), "--raw", reference])


def copy_image(source, destination, authfile):
    subprocess.run(
        ["skopeo", "copy", "--preserve-digests", "--authfile", str(authfile), source, destination],
        check=True,
    )


def verify_platform_manifest(raw, image):
    require(sha256(raw) == image["manifestDigest"], "Platform manifest digest mismatch")
    manifest = json.loads(raw)
    require(manifest["mediaType"] == MANIFEST, "Expected a single-platform OCI manifest")
    require(manifest["config"]["digest"] == image["configDigest"], "Image config digest mismatch")
    require(manifest["layers"], "Image has no layers")
    return manifest


def verify_layout(directory, image):
    def checked_blob(descriptor):
        digest = descriptor["digest"]
        require(DIGEST.fullmatch(digest), f"Invalid blob reference: {digest}")
        path = directory / "blobs" / "sha256" / digest.split(":")[1]
        with path.open("rb") as stream:
            actual = hashlib.file_digest(stream, "sha256").hexdigest()
        require(f"sha256:{actual}" == digest and path.stat().st_size == descriptor["size"], f"Blob mismatch: {digest}")
        return path

    index = json.loads((directory / "index.json").read_bytes())
    descriptors = index["manifests"]
    require(len(descriptors) == 1, "Expected exactly one staged manifest")
    manifest = verify_platform_manifest(checked_blob(descriptors[0]).read_bytes(), image)
    config = json.loads(checked_blob(manifest["config"]).read_bytes())
    require(all(config.get(key) == value for key, value in PLATFORM.items()), "Image platform mismatch")
    require(image["versionEnv"] in config["config"]["Env"], "Image version mismatch")
    for layer in manifest["layers"]:
        checked_blob(layer)
    return len(manifest["layers"]), sum(layer["size"] for layer in manifest["layers"])


def stage_images(entries, staging):
    staging.mkdir(mode=0o700, parents=True, exist_ok=True)
    authfile = staging / "anonymous-auth.json"
    authfile.write_text('{"auths":{}}\n')
    for name, image in entries.items():
        source = f"docker://{image['source']}"
        index_raw = inspect_raw(f"{source}@{image['sourceIndexDigest']}", authfile)
        require(sha256(index_raw) == image["sourceIndexDigest"], f"Official index digest mismatch: {name}")
        index = json.loads(index_raw)
        matches = [item for item in index["manifests"] if item.get("platform") == PLATFORM]
        require(len(matches) == 1 and matches[0]["digest"] == image["manifestDigest"], f"Official platform mismatch: {name}")
        layout = staging / name
        copy_image(f"{source}@{image['manifestDigest']}", f"oci:{layout}:verified", authfile)
        layers, size = verify_layout(layout, image)
        print(f"OFFICIAL_IMAGE_VERIFIED {name} {image['sourceIndexDigest']} {image['manifestDigest']} {image['versionEnv']} layers={layers} bytes={size}", flush=True)


def publish_images(entries, staging, authfile):
    # Revalidate both staged images before writing any package.
    for name, image in entries.items():
        verify_layout(staging / name, image)

    for name, image in entries.items():
        remote = f"docker://{image['destination']}"
        tag = "verified-amd64-" + image["manifestDigest"].split(":")[1]
        copy_image(f"oci:{staging / name}:verified", f"{remote}:{tag}", authfile)
        by_digest = f"{remote}@{image['manifestDigest']}"
        anonymous_auth = staging / "anonymous-auth.json"
        remote_manifest = inspect_raw(by_digest, anonymous_auth)
        verify_platform_manifest(remote_manifest, image)
        require(inspect_raw(f"{remote}:{tag}", anonymous_auth) == remote_manifest, f"Registry tag mismatch: {name}")
        readback = staging / f"ghcr-{name}"
        copy_image(by_digest, f"oci:{readback}:verified", anonymous_auth)
        layers, size = verify_layout(readback, image)
        print(f"GHCR_IMAGE_VERIFIED {image['destination']}@{image['manifestDigest']} {image['configDigest']} layers={layers} bytes={size}", flush=True)


def emit_ci_dockerfile(entries):
    node = entries["node"]
    dockerfile = (ROOT / "Dockerfile").read_bytes()
    first_line, newline, instructions = dockerfile.partition(b"\n")
    expected = f"FROM node:{node['sourceTag']}".encode()
    require(newline and first_line.rstrip(b"\r") == expected, "Production Node base changed; refresh the CI lock")
    if first_line.endswith(b"\r"):
        newline = b"\r\n"

    postgres = entries["postgres"]
    postgres_ref = f"{postgres['destination']}@{postgres['manifestDigest']}"
    workflow = (ROOT / ".github" / "workflows" / "backend-tests.yml").read_text()
    actual_refs = re.findall(r"^\s*image:\s*([^\s]+)\s*$", workflow, re.M)
    require(actual_refs == [postgres_ref, postgres_ref], "PostgreSQL CI service references differ from the lock")
    sys.stdout.buffer.write(f"FROM {node['destination']}@{node['manifestDigest']}".encode() + newline + instructions)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    stage = commands.add_parser("stage")
    stage.add_argument("directory", type=Path)
    publish = commands.add_parser("publish")
    publish.add_argument("directory", type=Path)
    publish.add_argument("authfile", type=Path)
    commands.add_parser("ci-dockerfile")
    args = parser.parse_args()
    entries = read_lock()
    if args.command == "stage":
        stage_images(entries, args.directory)
    elif args.command == "publish":
        publish_images(entries, args.directory, args.authfile)
    else:
        emit_ci_dockerfile(entries)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        sys.exit(f"CI image verification failed: {error}")
