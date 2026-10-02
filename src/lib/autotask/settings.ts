import { getCurrentUser } from "./auth.ts";
import { autotaskFetch } from "./api.ts";

function readAccountSetting(key: string): string | null {
  const userId = getCurrentUser()?.id;
  return userId ? localStorage.getItem(key + ":" + userId) : null;
}

function writeAccountSetting(key: string, value: string): void {
  const userId = getCurrentUser()?.id;
  if (userId) localStorage.setItem(key + ":" + userId, value);
}

export interface NvidiaModelOption {
  id: string;
  name: string;
  description: string;
  badge: string;
}

export const AVAILABLE_NVIDIA_MODELS: NvidiaModelOption[] = [
  {
    id: "nvidia/llama-3.1-nemotron-70b-instruct",
    name: "NVIDIA Nemotron 70B",
    description: "Flagship 70B model optimized by NVIDIA for accurate reasoning, real-time news synthesis, and instruction following.",
    badge: "Recommended",
  },
  {
    id: "mistralai/mistral-large-2-instruct",
    name: "Mistral Large 2 (123B)",
    description: "Top-tier 123B frontier model with exceptional reasoning, broad context, and high accuracy.",
    badge: "Frontier",
  },
  {
    id: "mistralai/mistral-7b-instruct-v0.3",
    name: "Mistral 7B v0.3",
    description: "Ultra-fast, lightweight model ideal for quick bullet-point briefings.",
    badge: "Fast",
  },
  {
    id: "nvidia/nemotron-4-340b-instruct",
    name: "NVIDIA Nemotron-4 340B",
    description: "Massive 340B titan model designed for complex analysis and deep synthetic reasoning.",
    badge: "Titan 340B",
  },
];

// NVIDIA Storage Keys
const NVIDIA_KEY_STORAGE = "autotask_nvidia_key";
const NVIDIA_MODEL_STORAGE = "autotask_nvidia_model";
export const DEFAULT_NVIDIA_MODEL = "nvidia/llama-3.1-nemotron-70b-instruct";

const AUTH_TOKEN_STORAGE = "autotask_session_token";

export interface UserSettingsPayload {
  nvidiaApiKey?: string;
  nvidiaModel?: string;
}

export function applyCloudSettings(settings?: UserSettingsPayload | null): void {
  if (!settings) return;
  if (settings.nvidiaApiKey) {
    writeAccountSetting(NVIDIA_KEY_STORAGE, settings.nvidiaApiKey.trim());
  }
  if (settings.nvidiaModel) {
    writeAccountSetting(NVIDIA_MODEL_STORAGE, settings.nvidiaModel.trim());
  }
}

export async function saveSettingsToServer(partial: UserSettingsPayload): Promise<void> {
  const token = localStorage.getItem(AUTH_TOKEN_STORAGE);
  if (!token) return;

  try {
    await autotaskFetch("/api/autotask/settings", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${token}`,
      },
      body: JSON.stringify(partial),
    });
  } catch (err) {
    console.debug("[Autotask] Failed to persist settings to server:", err);
  }
}

export async function syncSettingsFromServer(): Promise<UserSettingsPayload | null> {
  const token = localStorage.getItem(AUTH_TOKEN_STORAGE);
  if (!token) return null;

  try {
    const res = await autotaskFetch("/api/autotask/settings", {
      headers: {
        "Authorization": `Bearer ${token}`,
      },
    });
    if (res.ok) {
      const data = await res.json();
      if (data.ok && data.settings && localStorage.getItem(AUTH_TOKEN_STORAGE) === token) {
        applyCloudSettings(data.settings);
        return data.settings;
      }
    }
  } catch (err) {
    console.debug("[Autotask] Failed to fetch settings from server:", err);
  }
  return null;
}

// NVIDIA Helpers
export function getNvidiaApiKey(): string {
  return (readAccountSetting(NVIDIA_KEY_STORAGE) || "").trim();
}

export function setNvidiaApiKey(key: string): void {
  const cleanKey = key.trim();
  writeAccountSetting(NVIDIA_KEY_STORAGE, cleanKey);
  void saveSettingsToServer({ nvidiaApiKey: cleanKey });
}

export function getNvidiaModel(): string {
  const stored = readAccountSetting(NVIDIA_MODEL_STORAGE);
  if (!stored) return DEFAULT_NVIDIA_MODEL;

  const validIds = AVAILABLE_NVIDIA_MODELS.map((m) => m.id);
  if (!validIds.includes(stored)) {
    writeAccountSetting(NVIDIA_MODEL_STORAGE, DEFAULT_NVIDIA_MODEL);
    return DEFAULT_NVIDIA_MODEL;
  }
  return stored;
}

export function setNvidiaModel(model: string): void {
  writeAccountSetting(NVIDIA_MODEL_STORAGE, model);
  void saveSettingsToServer({ nvidiaModel: model });
}

export async function testNvidiaKey(apiKey: string, model: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await autotaskFetch("/api/autotask/validate-key", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ apiKey: apiKey.trim(), model }),
      signal: AbortSignal.timeout(18_000),
    });
    const data = await res.json().catch(() => null);
    if (res.ok && data?.ok === true && data.testedModel === model) return { ok: true };
    return {
      ok: false,
      error: typeof data?.error === "string" ? data.error : res.ok
        ? "The AutoTask backend did not test the selected model. Update or restart the backend and try again."
        : `The AutoTask backend could not test the connection (HTTP ${res.status}).`,
    };
  } catch {
    return { ok: false, error: "Could not reach the AutoTask backend or the request timed out. Try again." };
  }
}
