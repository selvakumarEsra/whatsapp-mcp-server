import { readFileSync } from 'fs';

export interface WhitelistEntry {
  type: 'dm' | 'group';
  label: string;
}

export interface MediaConfig {
  enabled: boolean;
  baseDir: string;
  sendRoot?: string;
}

export interface LoggingConfig {
  level: string;
  file: string;
}

export interface HttpSendConfig {
  port: number;
  tokenFile: string;
}

export interface DatabaseConfig {
  file: string;
  groupSyncIntervalHours?: number;
  messageRetentionHours?: number;
}

// REQ-WA-GW-001: a single client credential for the public gateway. `key` is the
// secret presented in the `X-API-Key` header; `label` identifies it in logs;
// `ratePerMinute` optionally overrides gateway.defaultRatePerMinute for this key.
export interface GatewayApiKey {
  key: string;
  label: string;
  ratePerMinute?: number;
}

// REQ-WA-GW-004: the upstream WhatsApp HTTP bridge the gateway proxies to. Host
// is implicitly 127.0.0.1 (the bridge never binds elsewhere); `tokenFile` is the
// loopback bearer-token file the bridge writes (HttpSendConfig.tokenFile).
export interface GatewayUpstream {
  port: number;
  tokenFile: string;
}

// REQ-WA-GW-006: configuration for the standalone public gateway process.
export interface GatewayConfig {
  host?: string;
  port: number;
  apiKeys: GatewayApiKey[];
  defaultRatePerMinute?: number;
  maxBodyBytes?: number;
  upstream: GatewayUpstream;
}

export interface AppConfig {
  conversations: Record<string, WhitelistEntry>;
  authDir: string;
  media: MediaConfig;
  logging: LoggingConfig;
  contacts?: Record<string, string>;
  http?: HttpSendConfig;
  database?: DatabaseConfig;
  gateway?: GatewayConfig;
}

// REQ-WA-MSGAPI-005: this is the sole entry point for the conversations
// whitelist — loaded once from WHATSAPP_CONFIG at startup. The HTTP surface
// (startHttpSend) only reads the resulting Set and never mutates it, so there
// is no runtime pairing/whitelist-mutation path.
// @implements REQ-WA-MSGAPI-005
// @implements REQ-WA-STARTUP-001
export function loadConfig(): AppConfig {
  const configPath = process.env.WHATSAPP_CONFIG;
  if (!configPath) {
    throw new Error('WHATSAPP_CONFIG env var is not set');
  }

  // Surface read/parse failures as single-line, human-readable Errors rather
  // than a raw ENOENT/SyntaxError, so the startup failure path (failStartup)
  // can report a clean reason. Field-level validation is out of scope.
  let raw: string;
  try {
    raw = readFileSync(configPath, 'utf-8');
  } catch (e) {
    throw new Error(`cannot read config file '${configPath}': ${e instanceof Error ? e.message : String(e)}`);
  }

  try {
    return JSON.parse(raw);
  } catch (e) {
    throw new Error(`invalid JSON in config file '${configPath}': ${e instanceof Error ? e.message : String(e)}`);
  }
}
