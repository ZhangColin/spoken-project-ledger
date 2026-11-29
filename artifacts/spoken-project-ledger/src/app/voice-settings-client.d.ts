import type { VoiceSettings } from "./voice-key-storage.js";

type Fetcher = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
type SaveInput = {
  apiKey?: string;
  transcriptionApiKey?: string;
  settings: Record<string, unknown>;
};

export function loadAccountVoiceSettings(
  fetcher: Fetcher,
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">,
  scope: string,
): Promise<{ settings: VoiceSettings | null; error: string | null; unauthorized: boolean }>;

export function saveAccountVoiceSettings(
  fetcher: Fetcher,
  storage: Pick<Storage, "setItem">,
  scope: string,
  input: SaveInput,
): Promise<VoiceSettings>;
