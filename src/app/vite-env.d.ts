/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** API origin. Dev default: "" (same origin, through the Vite proxy). Build default: https://api.simline.dev */
  readonly VITE_API_BASE_URL?: string
  /** Cloudflare Turnstile site key (public). Dev default: the always-pass test key. */
  readonly VITE_TURNSTILE_SITE_KEY?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
