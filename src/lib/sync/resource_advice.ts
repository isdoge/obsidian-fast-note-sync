import { $ } from "../../i18n/lang";

export interface ResourceHints {
  cpuLimited?: boolean;
  memoryLimited?: boolean;
}

export function resourceAdvice(hints?: ResourceHints): { key: string; text: string } | null {
  const device = typeof navigator === "undefined" ? undefined : navigator as Navigator & { deviceMemory?: number };
  const low = (n?: number) => typeof n === "number" && n > 0 && n <= 2;
  const local = low(device?.hardwareConcurrency) || low(device?.deviceMemory);
  const cpu = hints?.cpuLimited === true;
  const memory = hints?.memoryLimited === true;
  const reasons: string[] = [];
  if (local) reasons.push($("ui.resource.local_limited"));
  if (cpu) reasons.push($("ui.resource.server_cpu_limited"));
  if (memory) reasons.push($("ui.resource.server_memory_limited"));
  if (!reasons.length) return null;
  return {
    key: [local, cpu, memory].map(Number).join(""),
    text: `${reasons.join($("ui.resource.reason_separator"))}${$("ui.resource.advice")}`,
  };
}
