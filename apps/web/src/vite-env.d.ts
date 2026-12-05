/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Grafana, for the engineering SLIs the admin dashboard links out to (005 §8c). */
  readonly VITE_GRAFANA_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
