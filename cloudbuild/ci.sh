#!/usr/bin/env bash
# The tests step of cloudbuild/pr.yaml (our fork's PR check; upstream's own CI is .github/workflows, which does not
# run here). Runs as root in the pinned python:3.12 image (git, bash, curl), from the repo root.
#   1. Bun: the official release zip, version and sha256 pinned (sha256 from the release's SHASUMS256.txt). The
#      version is the floor in package.json "packageManager".
#   2. Native addon: the free 2-vCPU machine cannot build crates/pi-natives (Rust, Bazel) in time, so this uses the
#      prebuilt linux-x64 addon upstream publishes to npm for the version in packages/natives/package.json, sha256
#      pinned (it matches the registry's sha512 integrity). When an upstream sync moves that version, this fails with
#      the line to update. Native code changed after that release is not what the tests run against.
#   3. GitHub CLI: the official release tarball, version and sha256 pinned (sha256 from the release's
#      gh_<version>_checksums.txt). Upstream's suite assumes `gh` is installed, as on a developer machine: the
#      @git mention source returns early without it (test/autocomplete/unified-mentions.test.ts). It is never
#      authenticated here; nothing in the run has a token.
#   4. As an unprivileged user that owns the checkout: bun install --frozen-lockfile, then the repo's own commands:
#      `bun run check:ts` (oxlint, oxfmt --check, tsgo per package: upstream's ci:check:full) and
#      `bun run test:ts` (scripts/ci-test-ts.ts local-ts: every TS package suite, no Rust tests).
set -euo pipefail
bun_version=1.4.4
bun_sha256=bf8ccbfb2b0b80159e0f9a6d15c55317add8077534dbc6130a3edb52fccb395c
natives_version=19.6.1
natives_sha256=0c773cba0f6b4a5a0ee57d68cd17f501650bfa0b4fd5b0a63400bc7a83f3f587
gh_version=2.106.0
gh_sha256=a476449fa9625413c54a3734eded62e9e480e49f421ff08e7f3b3879c059a033

curl -fsSLo /tmp/bun.zip "https://github.com/oven-sh/bun/releases/download/bun-v$bun_version/bun-linux-x64.zip"
echo "$bun_sha256  /tmp/bun.zip" | sha256sum -c -
python3 -m zipfile -e /tmp/bun.zip /tmp/bun
install -m 0755 /tmp/bun/bun-linux-x64/bun /usr/local/bin/bun
rm -rf /tmp/bun /tmp/bun.zip
bun --version

curl -fsSLo /tmp/gh.tgz "https://github.com/cli/cli/releases/download/v$gh_version/gh_${gh_version}_linux_amd64.tar.gz"
echo "$gh_sha256  /tmp/gh.tgz" | sha256sum -c -
mkdir /tmp/gh
tar -xzf /tmp/gh.tgz -C /tmp/gh --no-same-owner
install -m 0755 "/tmp/gh/gh_${gh_version}_linux_amd64/bin/gh" /usr/local/bin/gh
rm -rf /tmp/gh /tmp/gh.tgz
gh --version

want=$(python3 -c 'import json; print(json.load(open("packages/natives/package.json"))["version"])')
if [ "$want" != "$natives_version" ]; then
  echo "packages/natives is $want, but cloudbuild/ci.sh pins the prebuilt addon at $natives_version."
  echo "Update natives_version and natives_sha256 there (sha256 of"
  echo "https://registry.npmjs.org/@oh-my-pi/pi-natives-linux-x64/-/pi-natives-linux-x64-$want.tgz)."
  exit 1
fi
curl -fsSLo /tmp/natives.tgz \
  "https://registry.npmjs.org/@oh-my-pi/pi-natives-linux-x64/-/pi-natives-linux-x64-$natives_version.tgz"
echo "$natives_sha256  /tmp/natives.tgz" | sha256sum -c -
mkdir /tmp/natives
tar -xzf /tmp/natives.tgz -C /tmp/natives --no-same-owner
cp /tmp/natives/package/pi_natives.linux-x64*.node packages/natives/native/  # 19.x: pi_natives.linux-x64.node
rm -rf /tmp/natives /tmp/natives.tgz

useradd --create-home ci
chown -R ci: .
# OMP_TEST_TIMEOUT: the per-test ceiling upstream's CI sets for its slower runners (scripts/ci-test-ts.ts). CI is
# left unset on purpose: with CI set, the runner runs chunks one at a time and stops at the first failing package;
# without it, it runs two chunks at once (one per vCPU, about 1 GB each) and lists every failure.
runuser -u ci -- env -i HOME=/home/ci PATH=/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8 OMP_TEST_TIMEOUT=120 \
  bash -euc 'bun install --frozen-lockfile; bun run check:ts; bun run test:ts'
