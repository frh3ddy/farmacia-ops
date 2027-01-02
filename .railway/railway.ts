import { bucket, database, defineRailway, github, project, service, volume } from "railway/iac";

export default defineRailway(() => {
  const farmaciaOps = github("frh3ddy/farmacia-ops", { branch: "main", checkSuites: false, rootDirectory: "." });

  // Images pinned to what production runs: the postgres()/redis() helpers
  // default to the SDK's current image (postgres:18 in 3.16.0), and a major
  // Postgres bump can't start on the existing data directory.
  // No public TCP proxies: the api and worker reach both databases over the
  // private network (*.railway.internal). `null` removes a proxy; leaving the
  // port out or `{}` leaves an existing one in place.
  const Redis = database("Redis", "redis", { image: "redis:8.2.9", region: "us-east4-eqdc4a" });
  Redis.deploy = { startCommand: "/bin/sh -c \"rm -rf $RAILWAY_VOLUME_MOUNT_PATH/lost+found/ && exec docker-entrypoint.sh redis-server --requirepass $REDIS_PASSWORD --save 60 1 --dir $RAILWAY_VOLUME_MOUNT_PATH\"" };
  Redis.networking = { privateNetworkEndpoint: "redis", tcpProxies: { "6379": null } };
  const Postgres = database("Postgres", "postgres", { image: "ghcr.io/railwayapp-templates/postgres-ssl:17", region: "us-east4-eqdc4a" });
  Postgres.networking = { privateNetworkEndpoint: "postgres", tcpProxies: { "5432": null } };
  const redisVolume = volume("redis-volume", { alerts: { usage: { "100": {}, "80": {}, "95": {} } }, allowOnlineResize: true, region: "us-east4-eqdc4a", sizeMB: 500 });
  const postgresVolume = volume("postgres-volume", { alerts: { usage: { "100": {}, "80": {}, "95": {} } }, allowOnlineResize: true, region: "us-east4-eqdc4a", sizeMB: 750 });
  const api = service("api", {
    source: farmaciaOps,
    // /prisma/**: a schema-only change must still deploy the api, whose
    // pre-deploy step is the only place migrations run.
    build: { buildCommand: "npm run build:web && npm run build:api", buildEnvironment: "V3", builder: "RAILPACK", watchPatterns: ["/apps/api/**", "/apps/web/**", "/prisma/**"] },
    // node directly, not `npm run start:api`: the npm chain kept two npm
    // processes resident. The heap cap makes V8 collect and shrink instead of
    // growing toward the 8 GB container limit; raise it on "heap out of memory".
    start: "node --max-old-space-size=512 apps/api/dist/main",
    // Migrations run once per deploy in their own container, before the new api
    // starts — not at boot, where `npx` added memory during deploy overlap and
    // a failed migration crashed the new container instead of stopping the deploy.
    preDeploy: "npx prisma migrate deploy",
    // Switch traffic only once Nest is listening (GET / is public).
    healthcheck: "/",
    replicas: { "us-west2": 1 },
  });
  const worker = service("worker", {
    source: farmaciaOps,
    build: { buildCommand: "npm run build:worker", buildEnvironment: "V3", builder: "RAILPACK", watchPatterns: ["/apps/worker/**", "/package.json", "/package-lock.json", "/prisma/**"] },
    start: "node --max-old-space-size=256 apps/worker/dist/worker.js",
    replicas: { "us-west2": 1 },
    networking: { privateNetworkEndpoint: "giving-creation" },
  });

  // Nightly copy of the database, 3:30 am in Mexico City. Keeps 30 days (ops/db-backup/backup.sh).
  // Its variables are set once on Railway, all as references: PGHOST, PGPORT, PGUSER, PGPASSWORD and PGDATABASE
  // from Postgres (${{Postgres.PGHOST}}…); S3_ENDPOINT, S3_REGION, S3_BUCKET, S3_ACCESS_KEY_ID and
  // S3_SECRET_ACCESS_KEY from the bucket (${{db-backups.ENDPOINT}}…).
  const backups = bucket("db-backups", { region: "iad" });
  const dbBackup = service("db-backup", {
    source: github("frh3ddy/farmacia-ops", { branch: "main", checkSuites: false, rootDirectory: "ops/db-backup" }),
    build: { builder: "DOCKERFILE", dockerfilePath: "Dockerfile", watchPatterns: ["/ops/db-backup/**"] },
    deploy: { cronSchedule: "30 9 * * *", restartPolicyType: "NEVER" },
    replicas: { "us-east4-eqdc4a": 1 },
  });

  return project("Farmacia", {
    variables: { managed: false },
    resources: [api, worker, dbBackup, backups, Redis, Postgres, redisVolume, postgresVolume],
  });
});
