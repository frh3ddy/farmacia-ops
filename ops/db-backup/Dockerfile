# Same major version as production: pg_dump refuses a newer server, so raise this when Postgres is upgraded.
FROM postgres:17-alpine
RUN apk add --no-cache rclone
COPY backup.sh /backup.sh
USER postgres
# Railway never ends a cron run and skips the next ones while it lasts, so the job has its own limit.
# No exec: as process 1 the script would ignore the limit's signals.
ENTRYPOINT ["sh", "-c", "timeout -k 30 \"${MAX_SECONDS:-1800}\" sh /backup.sh; exit $?"]
