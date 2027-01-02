#!/bin/bash
# Runs the real backup image against a throwaway Postgres and S3 server. Needs Docker. Usage: ops/db-backup/test.sh
set -uo pipefail
cd "$(dirname "$0")" || exit 1
id=db-backup-test-$$
failed=0
# shellcheck disable=SC2329 # called by the trap
cleanup() { docker rm -f "$id-pg" "$id-s3" >/dev/null 2>&1; docker network rm "$id" >/dev/null 2>&1; docker rmi "$id" >/dev/null 2>&1; }
trap cleanup EXIT

check() { # description, expected, actual
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected [$2], got [$3]"; failed=1; fi
}
backup() { # extra docker args
  docker run --rm --network "$id" -e PGHOST="$id-pg" -e PGPORT=5432 -e PGUSER=postgres -e PGPASSWORD=secret -e PGDATABASE=postgres \
    -e S3_ENDPOINT="http://$id-s3:8080" -e S3_REGION=auto -e S3_BUCKET=backups -e S3_ACCESS_KEY_ID=key -e S3_SECRET_ACCESS_KEY=keysecret \
    -e RCLONE_S3_FORCE_PATH_STYLE=true "$@" "$id" >/tmp/"$id".log 2>&1
  echo $?
}
s3() { docker exec "$id-s3" sh -c "$1"; }
count() { s3 'ls /data/backups/daily | wc -l' | tr -d ' '; }
psql_() { docker exec -i "$id-pg" psql -U postgres -v ON_ERROR_STOP=1 -qAt "$@"; }

docker build -q -t "$id" . >/dev/null || { echo "FAIL the image does not build"; exit 1; }
docker network create "$id" >/dev/null
docker run -d --name "$id-pg" --network "$id" -e POSTGRES_PASSWORD=secret postgres:17-alpine >/dev/null
docker run -d --name "$id-s3" --network "$id" --user root --entrypoint sh "$id" -c \
  'mkdir -p /data/backups/daily && exec rclone serve s3 --auth-key key,keysecret --addr :8080 --dir-cache-time 0s /data' >/dev/null
for _ in $(seq 30); do psql_ -h 127.0.0.1 -c 'select 1' >/dev/null 2>&1 && break; sleep 1; done
for t in Sale Product Inventory; do psql_ -c "create table \"$t\"(id int primary key, total numeric); insert into \"$t\" select g, g*1.5 from generate_series(1,5000) g"; done
psql_ -c 'create database restored' ; psql_ -c 'create database emptied'

# Replaces what is stored with one small copy per age in days.
# shellcheck disable=SC2016 # the container expands it
seed() {
  docker exec "$id-s3" sh -c 'rm -f /data/backups/daily/*; cd /data/backups/daily; now=$(date +%s)
    for d in "$@"; do t=$((now - d*86400)); f="farmacia-$(date -u -d @$t +%Y-%m-%dT%H%MZ).dump"; echo old > "$f"; touch -d @$t "$f"; done' sh "$@"
}
older_than_30() { s3 'find /data/backups/daily -type f -mtime +30 | wc -l' | tr -d ' '; }
fails() { # description, extra docker args: the job fails and the 5 stored copies stay
  local what=$1; shift
  # shellcheck disable=SC2046 # one argument per age
  seed $(seq 31 35)
  check "$what fails the job" yes "$([ "$(backup "$@")" != 0 ] && echo yes)"
  check "$what uploads and deletes nothing" "5 5" "$(count) $(older_than_30)"
}

fails "a wrong database password" -e PGPASSWORD=wrong
fails "a refused upload" -e S3_SECRET_ACCESS_KEY=wrong
fails "a missing setting" -e S3_BUCKET=
fails "a database without its tables" -e PGDATABASE=emptied

psql_ -c 'create table keep as table "Sale"; truncate "Sale"'
fails "a database with no sales"
psql_ -c 'insert into "Sale" table keep; drop table keep'

seed 1 2
# shellcheck disable=SC2016
s3 'cd /data/backups/daily && head -c 1000000 /dev/urandom > "$(ls | tail -1)"'
check "a copy under half the size of the last one fails the job" yes "$([ "$(backup)" != 0 ] && echo yes)"
check "a copy under half the size uploads nothing" 2 "$(count)"

docker exec -d "$id-pg" psql -U postgres -c 'begin; lock table "Sale"; select pg_sleep(20)'; sleep 1
start=$(date +%s)
check "a job that hangs is stopped" yes "$([ "$(backup -e MAX_SECONDS=4)" != 0 ] && echo yes)"
check "it is stopped by its time limit" yes "$([ $(($(date +%s) - start)) -lt 15 ] && echo yes)"
psql_ -c "select pg_terminate_backend(pid) from pg_stat_activity where query like '%pg_sleep%' and pid <> pg_backend_pid()" >/dev/null

seed
check "the first run, with nothing stored yet, succeeds" "0 1" "$(backup) $(count)"

# shellcheck disable=SC2046
seed $(seq 31 50)
check "after a long stop it succeeds" 0 "$(backup)"
check "after a long stop it keeps the newest 14" "14 13" "$(count) $(older_than_30)"

# shellcheck disable=SC2046
seed $(seq 1 16) 40 41
check "a normal run succeeds" 0 "$(backup)"
check "a normal run deletes only what is older than 30 days" "17 0" "$(count) $(older_than_30)"
check "the log has no passwords" 0 "$(grep -cE 'secret' /tmp/"$id".log)"

# shellcheck disable=SC2016
s3 'cat "/data/backups/daily/$(ls /data/backups/daily | tail -1)"' | docker exec -i "$id-pg" pg_restore -U postgres -d restored
check "the copy restores with every row" "5000|18753750.0" "$(psql_ -d restored -c 'select count(*), sum(total) from "Sale"')"

[ $failed = 0 ] || { echo "--- last job log"; cat /tmp/"$id".log; }
log=$(tail -1 /tmp/"$id".log); rm -f /tmp/"$id".log
echo "last job log: $log"; exit $failed
