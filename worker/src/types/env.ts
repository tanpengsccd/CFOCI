export interface Env {
  DB: D1Database;
  EVENT_HUB: DurableObjectNamespace;
  ASSETS?: Fetcher;
  ENCRYPTION_SECRET?: string;
  CFOCI_MASTER_KEY?: string;
  CF_OCI_MASTER_KEY?: string;
  KEY_SECRET?: string;
  SETUP_TOKEN?: string;
  APP_VERSION?: string;
  CFOCI_CHANNEL?: string;
  CFOCI_COMMIT_SHA?: string;
  WORKERS_CI_BRANCH?: string;
  WORKERS_CI_COMMIT_SHA?: string;
  PUBLIC_ORIGIN?: string;
  TRUST_PROXY_HEADERS?: string;
}
