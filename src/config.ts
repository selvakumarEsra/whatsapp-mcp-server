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

export interface AppConfig {
  conversations: Record<string, WhitelistEntry>;
  authDir: string;
  media: MediaConfig;
  logging: LoggingConfig;
  contacts?: Record<string, string>;
  http?: HttpSendConfig;
  database?: DatabaseConfig;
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
