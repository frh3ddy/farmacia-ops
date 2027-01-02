#!/bin/sh
# Nightly copy of the production database to the backups bucket. Any failure exits non-zero and deletes nothing.
# The bucket is in the same Railway project as the database, has no versioning, and this job's key can delete:
# losing the project or the account loses both. Save a copy outside Railway from time to time.
#
# To restore: download a file from the bucket's daily/ folder, then into an EMPTY database:
#   pg_restore --no-owner --no-privileges --exit-on-error -d <database url> <file>
# Test (needs Docker): ops/db-backup/test.sh
set -eu
: "${PGHOST:?}" "${PGUSER:?}" "${PGPASSWORD:?}" "${PGDATABASE:?}"
: "${S3_ENDPOINT:?}" "${S3_REGION:?}" "${S3_BUCKET:?}" "${S3_ACCESS_KEY_ID:?}" "${S3_SECRET_ACCESS_KEY:?}"

export RCLONE_CONFIG=/dev/null RCLONE_CONFIG_S3_TYPE=s3 RCLONE_CONFIG_S3_PROVIDER=Other
export RCLONE_CONFIG_S3_ENDPOINT="$S3_ENDPOINT" RCLONE_CONFIG_S3_REGION="$S3_REGION"
export RCLONE_CONFIG_S3_ACCESS_KEY_ID="$S3_ACCESS_KEY_ID" RCLONE_CONFIG_S3_SECRET_ACCESS_KEY="$S3_SECRET_ACCESS_KEY"
export RCLONE_S3_FORCE_PATH_STYLE="${RCLONE_S3_FORCE_PATH_STYLE:-false}" RCLONE_S3_NO_CHECK_BUCKET=true
export PGCONNECT_TIMEOUT=15 PGOPTIONS='-c default_transaction_read_only=on'

keep_newest=14 # always kept, however old
keep_days=30

now=$(date +%s)
name_at() { date -u -d "@$1" +farmacia-%Y-%m-%dT%H%MZ.dump; } # names sort by date
name=$(name_at "$now")
file="/tmp/$name"
dir="s3:$S3_BUCKET/daily"
fail() { echo "backup FAILED: $1" >&2; exit 1; }

# An emptied or wrong database would make a perfectly valid, useless copy.
for table in Sale Product Inventory; do
  rows=$(psql -XAt -v ON_ERROR_STOP=1 -c "select exists(select from \"$table\")")
  [ "$rows" = t ] || fail "table $table is empty"
done

pg_dump -Fc --no-owner --no-privileges --lock-wait-timeout=60s -f "$file"
pg_restore -f /dev/null "$file" # reads the whole copy back: a damaged one stops here

# If the data really did shrink this much, move the bigger copies out of daily/ by hand.
size=$(wc -c < "$file")
stored=$(rclone lsf "$dir" --files-only --include 'farmacia-*.dump' --format ps --separator ' ' | sort -r)
last=$(echo "$stored" | head -n 1 | cut -d ' ' -f 2)
[ $((size * 2)) -ge "${last:-0}" ] || fail "$size bytes is under half of the last copy ($last)"

rclone copyto "$file" "$dir/$name"
rclone check "$file" "$dir" --one-way --download # the stored copy is byte for byte the same

# Only after a good new copy.
cutoff=$(name_at $((now - keep_days * 86400)))
names=$(rclone lsf "$dir" --files-only --include 'farmacia-*.dump' | sort -r)
for old in $(echo "$names" | tail -n +$((keep_newest + 1))); do
  if expr "$old" \< "$cutoff" >/dev/null; then rclone deletefile "$dir/$old"; fi
done
echo "backup ok: $name, $size bytes, $(rclone lsf "$dir" | wc -l) copies kept"
