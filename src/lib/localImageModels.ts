import type { AppConfig } from "./appTypes";

export interface LocalImageModel {
  name: string;
  path: string;
  complete: boolean;
}

export interface LocalModelBinding {
  provider: "OMLX";
  port: number;
  model: string;
  imageModel: string;
}

export function localOmlxPort(endpoint: string): number | undefined {
  try {
    const url = new URL(endpoint);
    if (url.protocol !== "http:" || !["localhost", "127.0.0.1"].includes(url.hostname)
      || url.username || url.password || url.search || url.hash || !/^\/(?:v1\/?)?$/.test(url.pathname)) return;
    return Number(url.port || "80") || undefined;
  } catch {
    return;
  }
}

/** Read the run-scoped config used by the provider, never tool arguments or a global default. */
export function localModelBinding(config?: Partial<AppConfig>): LocalModelBinding | undefined {
  const local = config?.local;
  if (config?.activeProfile !== "local" || local?.provider !== "OMLX" || !local.model?.trim()
    || !local.imageModel?.startsWith("/")) return;
  const port = localOmlxPort(local.endpoint);
  if (!port) return;
  return { provider: "OMLX", port, model: local.model, imageModel: local.imageModel };
}
