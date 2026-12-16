import { z } from "zod";

export const DEFAULT_DEEPSEEK_MODEL = "deepseek-flash";

export const ModelEffortOptionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().optional(),
  /** For flat-variant CLIs like AGY where effort is encoded in the modelId (e.g. gemini-4-neon-high) */
  wireModelId: z.string().optional(),
  /** For split-parameter CLIs like Codex app-server where effort is passed as `effort` */
  wireEffort: z.string().optional(),
});
export type ModelEffortOption = z.infer<typeof ModelEffortOptionSchema>;

export const ModelCatalogEntrySchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1),
  description: z.string().optional(),
  efforts: z.array(ModelEffortOptionSchema).default([]),
  defaultEffort: z.string().nullable().optional(),
  isDefault: z.boolean().optional(),
  /** Direct wire modelId when the model has no effort variants */
  wireModelId: z.string().optional(),
});
export type ModelCatalogEntry = z.infer<typeof ModelCatalogEntrySchema>;

export const ExecutorModelCatalogSchema = z.object({
  executorId: z.string(),
  source: z.enum(["official_live", "fallback"]),
  fetchedAt: z.string(),
  attemptedAt: z.string().optional(),
  failure: z.string().optional(),
  models: z.array(ModelCatalogEntrySchema),
});
export type ExecutorModelCatalog = z.infer<typeof ExecutorModelCatalogSchema>;

const EFFORT_LABELS: Record<string, string> = {
  none: "无思考",
  low: "轻 (Low)",
  medium: "中 (Medium)",
  high: "高 (High)",
  xhigh: "极高 (XHigh)",
  max: "最大 (Max)",
  ultra: "Ultra",
  persistent: "持续 (Persistent)",
};

const EFFORT_ORDER = ["none", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"];

export function friendlyEffortLabel(effort: string): string {
  return EFFORT_LABELS[effort.toLowerCase()] ?? effort;
}

function sortEfforts(efforts: ModelEffortOption[]): ModelEffortOption[] {
  return [...efforts].sort((a, b) => {
    const ia = EFFORT_ORDER.indexOf(a.id.toLowerCase());
    const ib = EFFORT_ORDER.indexOf(b.id.toLowerCase());
    if (ia >= 0 && ib >= 0) return ia - ib;
    if (ia >= 0) return -1;
    if (ib >= 0) return 1;
    return a.id.localeCompare(b.id);
  });
}

/**
 * Parses `agy models` stdout into grouped base models with their officially supported reasoning efforts.
 * Example line: `gemini-4-neon-high             Gemini 4 Neon (High)`
 */
export function parseAgyModelsOutput(rawOutput: string): ModelCatalogEntry[] {
  // Strip ANSI escape codes & carriage-return spinner noise
  const cleaned = rawOutput
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
    .replace(/\r[^\n]*\r/g, "\n")
    .replace(/\r/g, "\n");

  const lines = cleaned
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.includes("Fetching available models"));

  const grouped = new Map<string, ModelCatalogEntry>();

  for (const line of lines) {
    // Non-TTY `agy models` outputs TSV (`id\tDisplay Name`); TTY outputs padded spaces (`id   Display Name`)
    const match = line.match(/^([a-z0-9][a-z0-9._-]+)(?:\t+|\s{2,})(.+)$/i);
    if (!match) continue;
    const wireId = match[1].trim();
    const rawName = match[2].trim();

    const effortMatch = wireId.match(/^(.+)-(none|low|medium|high|xhigh|max)$/i);
    if (effortMatch) {
      const baseId = effortMatch[1];
      const effortId = effortMatch[2].toLowerCase();
      const baseName = rawName.replace(/\s*\((?:None|Low|Medium|High|XHigh|Max)\)\s*$/i, "").trim() || baseId;
      let entry = grouped.get(baseId);
      if (!entry) {
        entry = {
          id: baseId,
          displayName: baseName,
          efforts: [],
          defaultEffort: null,
          isDefault: baseId === "gemini-4-neon",
        };
        grouped.set(baseId, entry);
      }
      if (!entry.efforts.some((e) => e.id === effortId)) {
        entry.efforts.push({
          id: effortId,
          label: friendlyEffortLabel(effortId),
          wireModelId: wireId,
        });
      }
    } else {
      if (!grouped.has(wireId)) {
        grouped.set(wireId, {
          id: wireId,
          displayName: rawName,
          efforts: [],
          defaultEffort: null,
          wireModelId: wireId,
        });
      }
    }
  }

  const result: ModelCatalogEntry[] = [];
  for (const entry of grouped.values()) {
    entry.efforts = sortEfforts(entry.efforts);
    if (entry.efforts.length > 0) {
      const preferredDefault =
        entry.efforts.find((e) => e.id === "medium")?.id ??
        entry.efforts.find((e) => e.id === "low")?.id ??
        entry.efforts[0].id;
      entry.defaultEffort = preferredDefault;
    }
    result.push(entry);
  }
  return result;
}

/**
 * Normalizes `codex app-server` `model/list` payload into unified ModelCatalogEntry[].
 */
export function normalizeCodexModelList(rawData: unknown): ModelCatalogEntry[] {
  const list = Array.isArray(rawData)
    ? rawData
    : rawData && typeof rawData === "object" && Array.isArray((rawData as any).data)
      ? (rawData as any).data
      : [];

  const entries: ModelCatalogEntry[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const m = item as Record<string, any>;
    if (m.hidden === true) continue;
    const id = String(m.model ?? m.id ?? "").trim();
    if (!id) continue;
    const displayName = String(m.displayName ?? id).trim();
    const rawEfforts = Array.isArray(m.supportedReasoningEfforts) ? m.supportedReasoningEfforts : [];
    const efforts: ModelEffortOption[] = rawEfforts
      .filter((e: any) => e && typeof e.reasoningEffort === "string")
      .map((e: any) => {
        const eid = String(e.reasoningEffort).trim();
        return {
          id: eid,
          label: friendlyEffortLabel(eid),
          description: typeof e.description === "string" ? e.description : undefined,
          wireModelId: id,
          wireEffort: eid,
        };
      });
    entries.push({
      id,
      displayName,
      description: typeof m.description === "string" ? m.description : undefined,
      efforts,
      defaultEffort: typeof m.defaultReasoningEffort === "string" ? m.defaultReasoningEffort : efforts[0]?.id ?? null,
      isDefault: Boolean(m.isDefault),
      wireModelId: id,
    });
  }
  return entries;
}

/**
 * Resolves a user's selected (modelId, reasoningEffort) against the executor's official model catalog
 * into concrete wire parameters for that adapter.
 */
export function resolveWireModelAndEffort(input: {
  catalog?: ModelCatalogEntry[] | null;
  modelId?: string | null;
  reasoningEffort?: string | null;
  fallbackModelId?: string | null;
}): { wireModelId: string | null; wireEffort: string | null } {
  const catalog = input.catalog ?? [];
  const requestedModel = input.modelId?.trim() || input.fallbackModelId?.trim() || null;
  const requestedEffort = input.reasoningEffort?.trim().toLowerCase() || null;

  if (!requestedModel) {
    const def = catalog.find((m) => m.isDefault) ?? catalog[0];
    if (!def) return { wireModelId: null, wireEffort: requestedEffort };
    if (def.efforts.length > 0) {
      const eff =
        (requestedEffort ? def.efforts.find((e) => e.id.toLowerCase() === requestedEffort) : null) ??
        (def.defaultEffort ? def.efforts.find((e) => e.id === def.defaultEffort) : null) ??
        def.efforts[0];
      return {
        wireModelId: eff.wireModelId ?? def.wireModelId ?? def.id,
        wireEffort: eff.wireEffort ?? null,
      };
    }
    return { wireModelId: def.wireModelId ?? def.id, wireEffort: null };
  }

  // 1. Exact base model match
  const baseMatch = catalog.find((m) => m.id === requestedModel);
  if (baseMatch) {
    if (baseMatch.efforts.length > 0) {
      const eff =
        (requestedEffort ? baseMatch.efforts.find((e) => e.id.toLowerCase() === requestedEffort) : null) ??
        (baseMatch.defaultEffort ? baseMatch.efforts.find((e) => e.id === baseMatch.defaultEffort) : null) ??
        baseMatch.efforts[0];
      return {
        wireModelId: eff.wireModelId ?? baseMatch.wireModelId ?? baseMatch.id,
        wireEffort: eff.wireEffort ?? null,
      };
    }
    return { wireModelId: baseMatch.wireModelId ?? baseMatch.id, wireEffort: null };
  }

  // 2. Wire variant match (e.g. saved defaultModel is already `gemini-4-neon-low`, and user selected `high`)
  for (const entry of catalog) {
    const existingVariant = entry.efforts.find((e) => e.wireModelId === requestedModel);
    if (existingVariant) {
      if (requestedEffort) {
        const overridden = entry.efforts.find((e) => e.id.toLowerCase() === requestedEffort);
        if (overridden) {
          return {
            wireModelId: overridden.wireModelId ?? entry.wireModelId ?? entry.id,
            wireEffort: overridden.wireEffort ?? null,
          };
        }
      }
      return {
        wireModelId: existingVariant.wireModelId ?? requestedModel,
        wireEffort: existingVariant.wireEffort ?? null,
      };
    }
  }

  // 3. Direct pass-through (e.g. custom OpenAI-compatible model or offline fallback)
  return { wireModelId: requestedModel, wireEffort: requestedEffort };
}
