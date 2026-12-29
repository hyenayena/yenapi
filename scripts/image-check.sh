#!/bin/sh
# Starts a built image the way the README says and checks what only a running container shows.
#   scripts/image-check.sh <image>        CHECK_OPTS: more options for docker run
set -eu
image=$1
name=yenapi-check-$$
tmp=$(mktemp -d)
clean() {
	docker rm -f "$name" >/dev/null 2>&1 || true
	docker volume rm "$name-data" "$name-work" >/dev/null 2>&1 || true
	rm -r "$tmp"
}
trap clean EXIT
trap 'exit 1' INT TERM
fail() {
	printf 'image check: %s\n' "$1" >&2
	docker logs --tail 50 "$name" >&2 || true
	exit 1
}

docker run --rm "$image" seccomp > "$tmp/seccomp.json"
# shellcheck disable=SC2086
docker run -d --name "$name" --security-opt seccomp="$tmp/seccomp.json" --security-opt no-new-privileges \
	-v "$name-data:/data" -v "$name-work:/workplace" ${CHECK_OPTS:-} "$image" >/dev/null

tries=0
until docker exec "$name" yenapi mod list > "$tmp/modules" 2>&1; do
	tries=$((tries + 1))
	[ "$tries" -lt 30 ] || { cat "$tmp/modules" >&2; fail 'the service does not answer'; }
	sleep 2
done
for module in core rules; do grep -qw "$module" "$tmp/modules" || { cat "$tmp/modules" >&2; fail "the module $module is not in the image"; }; done

user=$(docker exec "$name" cat /run/yena/user)
[ "${user%%:*}" != 0 ] || fail 'the service runs as root'
as_yena() { docker exec -u "$user" "$name" "$@"; }
as_yena sh -c 'python3 -m venv /tmp/venv && /tmp/venv/bin/python -c "import sys; sys.exit(sys.prefix == sys.base_prefix)"' || fail 'Python cannot make a venv'
as_yena bwrap --ro-bind / / --dev /dev --unshare-all --die-with-parent true || fail "the sandbox of the models' commands does not start"
[ "$(docker inspect -f '{{.RestartCount}} {{.State.Running}}' "$name")" = '0 true' ] || fail 'the container did not keep running'
printf 'image check: %s is fine\n' "$image"
