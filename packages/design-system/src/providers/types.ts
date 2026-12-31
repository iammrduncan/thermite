export interface ProviderModel {
  id: string;
  /** Optional unique option value (defaults to `id`). Use composite keys when models come from multiple providers. */
  value?: string;
  name?: string;
  contextWindow?: number;
  supportsToolUse?: boolean;
  supportsVision?: boolean;
  supportsReasoning?: boolean;
  group?: string;
}

export type ModelOption = ProviderModel;

export interface ProviderFieldDef {
  name: string;
  label: string;
  default?: string;
  hint?: string;
  options?: readonly { value: string; label: string }[];
}

export interface ProviderCatalogEntry {
  id: string;
  name: string;
  about: string;
  group: "sign-in" | "key" | "cloud" | "local" | "custom" | string;
  connect: "device" | "key" | "url" | "service-account";
  order?: number;
  signIn?: boolean;
  models?: "list" | "typed" | "none";
  modelsDev?: string | readonly string[];
  baseUrl?: string;
  docs?: string;
  start?: string;
  note?: string;
  keyPage?: string;
  steps?: readonly string[];
  hint?: string;
  fields?: readonly ProviderFieldDef[];
  unchecked?: boolean;
  tested?: boolean;
  plugin?: string;
  recommended?: string;
  /** True when no API key is required (URL providers still show an optional API key input). */
  keyless?: boolean;
}

export interface LocalServerInfo {
  kind: string;
  baseUrl: string;
}

export interface DeviceSignInState {
  id: string;
  way: "device" | "redirect" | "paste";
  expiresAt: number;
  url?: string;
  verificationUrl?: string;
  userCode?: string;
}

export interface ProviderConnectPayload {
  kind: string;
  name: string;
  apiKey?: string;
  serviceAccount?: string;
  baseUrl?: string;
  contextWindow?: number | null;
  fields?: Record<string, string>;
  modelIds?: string[];
}
