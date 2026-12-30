export interface SmokeForecastOptions {
  label: string;
  requireForecastData?: boolean;
  verifyCoastAndMcp?: boolean;
  expectedVersionId?: string;
  expectedWorkerName?: string;
  fetcher?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  now?: () => number;
  sleep?: (delayMs: number) => Promise<void>;
  requestTimeoutMs?: number;
  timeoutMs?: number;
  roundRetryIntervalMs?: number;
}

export interface SmokeForecastResult {
  status: "ok";
  baseUrl: string;
  spots: number;
  forecastReadModels: number;
  pendingForecastReadModels: number;
  coastDate?: string;
  mcpTools?: number;
  dataCheck: string;
  workerVersion?: string;
  versionConvergenceRounds?: number;
  generatedAt: string;
}

export function smokeForecastInstance(
  configuredUrl: string,
  options: SmokeForecastOptions
): Promise<SmokeForecastResult>;
