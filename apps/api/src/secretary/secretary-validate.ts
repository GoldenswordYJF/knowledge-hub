import { parseDueAt } from "./secretary-time";

export type Priority = "low" | "normal" | "high";
const PRIORITIES = new Set<string>(["low", "normal", "high"]);
const CTRL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g;

export class SecretaryValidationError extends Error {}

export interface AiTaskDraft {
  title: string;
  detail: string;
  dueAt: Date | null;
  priority: Priority;
  question: string | null;
  dependsOn: number[];
}

function text(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value.replace(CTRL, "").trim();
  if (!cleaned || cleaned.length > max) return null;
  return cleaned;
}

function priority(value: unknown): Priority {
  return typeof value === "string" && PRIORITIES.has(value) ? (value as Priority) : "normal";
}

export function hasCycle(edges: Array<[string, string]>): boolean {
  const adj = new Map<string, string[]>();
  for (const [a, b] of edges) {
    const list = adj.get(a) ?? [];
    list.push(b);
    adj.set(a, list);
  }
  const state = new Map<string, 0 | 1 | 2>();
  const visit = (node: string): boolean => {
    const s = state.get(node) ?? 0;
    if (s === 1) return true;
    if (s === 2) return false;
    state.set(node, 1);
    for (const next of adj.get(node) ?? []) if (visit(next)) return true;
    state.set(node, 2);
    return false;
  };
  const nodes = new Set<string>();
  for (const [a, b] of edges) {
    nodes.add(a);
    nodes.add(b);
  }
  for (const n of nodes) if (visit(n)) return true;
  return false;
}

export function wouldCreateCycle(existing: Array<[string, string]>, taskId: string, dependsOn: string[]): boolean {
  return hasCycle([...existing, ...dependsOn.map((id) => [taskId, id] as [string, string])]);
}

export function isDescendant(parentOf: Map<string, string | null>, candidate: string, ancestorId: string): boolean {
  let cur: string | null = candidate;
  const seen = new Set<string>();
  while (cur) {
    if (cur === ancestorId) return true;
    if (seen.has(cur)) return false;
    seen.add(cur);
    cur = parentOf.get(cur) ?? null;
  }
  return false;
}

export function normalizeAiTasks(data: unknown, now: Date, tz: string): { tasks: AiTaskDraft[]; dropped: number } {
  const raw = (data as { tasks?: unknown } | null)?.tasks;
  if (!Array.isArray(raw)) throw new SecretaryValidationError("模型未返回 tasks 数组");
  const kept: Array<{ orig: number; draft: AiTaskDraft }> = [];
  raw.slice(0, 20).forEach((item, orig) => {
    if (!item || typeof item !== "object") return;
    const row = item as Record<string, unknown>;
    const title = text(row.title, 120);
    if (!title) return;
    const due = parseDueAt(row.dueAt ?? null, now, tz);
    if (!due.ok) return;
    kept.push({
      orig,
      draft: {
        title,
        detail: typeof row.detail === "string" ? row.detail.replace(CTRL, "").slice(0, 2000) : "",
        dueAt: due.value,
        priority: priority(row.priority),
        question: text(row.question, 200),
        dependsOn: Array.isArray(row.dependsOn)
          ? [...new Set(row.dependsOn.filter((v): v is number => Number.isInteger(v)))]
          : [],
      },
    });
  });
  const indexMap = new Map<number, number>();
  kept.forEach((k, i) => indexMap.set(k.orig, i));
  const tasks: AiTaskDraft[] = [];
  kept.forEach((k, i) => {
    const deps = k.draft.dependsOn
      .map((j) => indexMap.get(j))
      .filter((v): v is number => v !== undefined && v !== i);
    tasks.push({ ...k.draft, dependsOn: [...new Set(deps)] });
  });
  if (hasCycle(tasks.flatMap((t, i) => t.dependsOn.map((d) => [`n${i}`, `n${d}`] as [string, string])))) {
    throw new SecretaryValidationError("模型返回的依赖存在环");
  }
  return { tasks, dropped: raw.length - kept.length };
}

export function validateBulkTasks(inputs: unknown, now: Date, tz: string): AiTaskDraft[] {
  if (!Array.isArray(inputs) || inputs.length < 1 || inputs.length > 20) {
    throw new SecretaryValidationError("任务数量必须为 1–20");
  }
  const tasks: AiTaskDraft[] = [];
  inputs.forEach((item, i) => {
    if (!item || typeof item !== "object") throw new SecretaryValidationError(`第 ${i + 1} 条格式无效`);
    const row = item as Record<string, unknown>;
    const title = text(row.title, 120);
    if (!title) throw new SecretaryValidationError(`第 ${i + 1} 条标题不能为空且不超过 120 字`);
    const due = parseDueAt(row.dueAt ?? null, now, tz);
    if (!due.ok) throw new SecretaryValidationError(`第 ${i + 1} 条日期无效或超出范围`);
    const rawPriority = row.priority;
    if (rawPriority !== undefined && !(typeof rawPriority === "string" && PRIORITIES.has(rawPriority))) {
      throw new SecretaryValidationError(`第 ${i + 1} 条优先级无效`);
    }
    let deps: number[] = [];
    if (row.dependsOn !== undefined) {
      if (!Array.isArray(row.dependsOn)) throw new SecretaryValidationError(`第 ${i + 1} 条依赖下标无效`);
      const idxs = row.dependsOn as unknown[];
      if (idxs.some((d) => !Number.isInteger(d))) throw new SecretaryValidationError(`第 ${i + 1} 条依赖下标无效`);
      deps = [...new Set(idxs as number[])];
      if (deps.some((d) => d < 0 || d >= inputs.length || d === i)) {
        throw new SecretaryValidationError(`第 ${i + 1} 条依赖下标无效`);
      }
    }
    tasks.push({
      title,
      detail: typeof row.detail === "string" ? row.detail.replace(CTRL, "").slice(0, 2000) : "",
      dueAt: due.value,
      priority: rawPriority === undefined ? "normal" : (rawPriority as Priority),
      question: null,
      dependsOn: deps,
    });
  });
  if (hasCycle(tasks.flatMap((t, i) => t.dependsOn.map((d) => [`n${i}`, `n${d}`] as [string, string])))) {
    throw new SecretaryValidationError("依赖存在环");
  }
  return tasks;
}
