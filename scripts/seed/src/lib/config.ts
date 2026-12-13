export interface SeedConfig {
  postgresUrl: string;
  scyllaHost: string;
  scyllaPort: number;
  authPort: number;
  chatPort: number;
  keyPort: number;
  mediaPort: number;
  /** The web app's origin, for invite links in messages. */
  webOrigin: string;
  s3: { endpoint: string; bucket: string; accessKey: string; secretKey: string; region: string };
}

export function loadConfig(): SeedConfig {
  return {
    postgresUrl:
      process.env.MEZA_POSTGRES_URL ??
      'postgres://meza:meza@localhost:5432/meza?sslmode=disable',
    scyllaHost: process.env.MEZA_SCYLLA_HOST ?? '127.0.0.1',
    // Set per worktree by scripts/ports.sh, like the service ports below.
    scyllaPort: Number(process.env.MEZA_SCYLLA_PORT ?? 9042),
    authPort: Number(process.env.MEZA_AUTH_PORT ?? 8081),
    chatPort: Number(process.env.MEZA_CHAT_PORT ?? 8082),
    keyPort: Number(process.env.MEZA_KEY_PORT ?? 8088),
    mediaPort: Number(process.env.MEZA_MEDIA_PORT ?? 8084),
    webOrigin: process.env.BASE_URL ?? 'http://localhost:4080',
    // The dev stack's defaults (deploy/docker/docker-compose.yml); reset
    // deletes seed attachments' objects with these.
    s3: {
      endpoint: process.env.MEZA_S3_ENDPOINT ?? 'http://localhost:9000',
      bucket: process.env.MEZA_S3_BUCKET ?? 'meza-media',
      accessKey: process.env.MEZA_S3_ACCESS_KEY ?? 'minioadmin',
      secretKey: process.env.MEZA_S3_SECRET_KEY ?? 'minioadmin',
      region: process.env.MEZA_S3_REGION ?? 'us-east-1',
    },
  };
}
