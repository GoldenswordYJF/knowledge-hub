import { TOPIC_LEVELS, type TopicLevel } from "@kh/shared";
import type { ResolvedRoute } from "../model/model-gateway.service";
import { env } from "../config/env";
import { normalizeKnowledgeName, selectKnowledgeChunks, type KnowledgeChunk } from "../knowledge/knowledge-extractor";
import { jsonCompletion, KnowledgeTruncationError } from "../knowledge/llm-json";

/** 一个 L1 话题（提案 §4.2 粒度档）：名词短语 + 层级 + 核心标记 + chunk 指针。 */
export interface ExtractedTopic {
  name: string;
  normalizedName: string;
  level: TopicLevel;
  core: boolean;
  definition: string;
  aliases: string[];
  chunkIds: string[];
}

const LEVEL_SET = new Set<string>(TOPIC_LEVELS);

/**
 * 话题层自己的停用词：只挡「问不出东西」的通用名词。
 * 刻意不复用知识层的 GENERIC_NAMES——那边把「需求/方案/参数」也当泛词，
 * 而这三者正是本层的合法层级名，会误杀「无人机需求」这类话题的构成词。
 */
const TOPIC_STOP = new Set(
  "一个 一种 一些 这个 那个 我们 你们 他们 本文 作者 文章 内容 情况 方面 问题 部分 之间 同时 一般 可能 实际 重要 常见 通常 简介 概述 前言 总结 备注 目录 章节 图表".split(" "),
);

export function usefulTopicName(name: string): boolean {
  const normalized = normalizeKnowledgeName(name);
  if (normalized.length < 2 || normalized.length > 40) return false;
  if (TOPIC_STOP.has(normalized)) return false;
  if (/^[\d\s./%:-]+$/.test(normalized)) return false;
  // 「2 台」这类「数字 + 单字量词」是数量不是话题；「3.5T 算力」仍要放行，故只挡结尾一个汉字。
  if (/^\d+(?:\.\d+)?\s*[一-龥]$/.test(normalized)) return false;
  if (/^(?:一个|一种|一些|一台|一架|一份|一套|关于|针对|基于的|系统的|平台的)/.test(normalized)) return false;
  return /[一-龥a-z0-9]/.test(normalized);
}

/**
 * 核心判据（提案 §4.2）：只认证据，不采信模型自报的 core——
 * 命中块数 ≥ `coreMinChunks`，或话题名出现在页标题/小节标题里。
 * 理由：K4 的 direct 判据直接吃「共享核心话题」，让幻觉写 core 等于让模型自己连线。
 */
export function isCoreTopic(
  topic: { normalizedName: string; chunkIds: string[] },
  page: { title: string; headings: string[] },
  minChunks: number,
): boolean {
  if (topic.chunkIds.length >= minChunks) return true;
  const normalizedTitle = normalizeKnowledgeName(page.title);
  return normalizedTitle.includes(topic.normalizedName) || page.headings.some((h) => normalizeKnowledgeName(h).includes(topic.normalizedName));
}

export function validateTopicRows(data: unknown, chunks: KnowledgeChunk[], pageTitle: string, headings: string[]): ExtractedTopic[] {
  const rows = Array.isArray(data) ? data : Array.isArray((data as Record<string, unknown> | null)?.topics) ? (data as Record<string, unknown>).topics : null;
  if (!Array.isArray(rows)) throw new Error("话题 JSON 不符合 schema");
  const known = new Set(chunks.map((c) => c.id));
  const page = { title: pageTitle, headings };
  const out: ExtractedTopic[] = [];
  const seen = new Set<string>();
  const hardCap = Math.max(env.topics.maxPerDoc, env.topics.hardCap);
  for (const raw of rows) {
    if (out.length >= hardCap) break;
    if (!raw || typeof raw !== "object") continue;
    const row = raw as Record<string, unknown>;
    const name = typeof row.name === "string" ? row.name.trim().slice(0, 80) : "";
    const level = typeof row.level === "string" ? row.level.trim() : "";
    if (!usefulTopicName(name) || !LEVEL_SET.has(level)) continue;
    const normalizedName = normalizeKnowledgeName(name);
    if (seen.has(normalizedName)) continue;
    const chunkIds = Array.isArray(row.chunkIds)
      ? [...new Set(row.chunkIds.filter((id): id is string => typeof id === "string" && known.has(id)))]
      : [];
    if (!chunkIds.length) continue;
    seen.add(normalizedName);
    out.push({
      name,
      normalizedName,
      level: level as TopicLevel,
      core: isCoreTopic({ normalizedName, chunkIds }, page, env.topics.coreMinChunks),
      definition: typeof row.definition === "string" ? row.definition.trim().slice(0, 400) : "",
      aliases: Array.isArray(row.aliases)
        ? [...new Set(row.aliases.map((a) => (typeof a === "string" ? normalizeKnowledgeName(a) : "")).filter((a) => a && a !== normalizedName))].slice(0, 4)
        : [],
      chunkIds,
    });
  }
  // 模型超发时按「核心优先、再按证据块数」裁到上限，而不是按输出顺序砍尾。
  if (out.length > env.topics.maxPerDoc) {
    out.sort((a, b) => Number(b.core) - Number(a.core) || b.chunkIds.length - a.chunkIds.length || a.normalizedName.localeCompare(b.normalizedName));
  }
  return out.slice(0, env.topics.maxPerDoc);
}

export class TopicExtractor {
  constructor(private readonly route: ResolvedRoute) {}

  async extract(
    pageTitle: string,
    chunks: KnowledgeChunk[],
    signal?: AbortSignal,
  ): Promise<{ topics: ExtractedTopic[]; selectedChunks: number; usage: { inputTokens: number; outputTokens: number } }> {
    const selected = selectKnowledgeChunks(chunks, env.topics.maxChunks, env.topics.maxTokens);
    const headings = [...new Set(selected.map((c) => c.headingPath).filter(Boolean))].slice(0, 40);
    const payload = selected.map((c) => ({ chunkId: c.id, heading: c.headingPath, title: c.title, text: c.text }));
    const run = (list: typeof payload, budget: number) => this.call(
      [
        {
          role: "system",
          content:
            `你是严谨的技术话题抽取器。从给定 chunks 里抽 1-${env.topics.maxPerDoc} 个「话题」：能独立成问的名词短语（技术对象、系统、器件、指标、方法名），不是完整句子、不是通用词、不是章节名。` +
            `level 只能是 ${TOPIC_LEVELS.join("/")}：需求=要解决的问题或指标要求，方案=总体设计或路线，实现=具体做法/算法/软件，器件=硬件与型号，参数=具名指标或取值。` +
            `每个话题必须给出实际提及它的 chunkId 列表（只能用最前面给出的 ID，不得编造）。` +
            `宁缺毋滥：抽不出就返回空数组。只输出 JSON 对象。`,
        },
        {
          role: "user",
          content: JSON.stringify({
            pageTitle,
            headings,
            chunks: list,
            outputSchema: { topics: [{ name: "无人机", level: "方案", definition: "一句话定义（依据原文）", aliases: ["UAV"], chunkIds: ["给定ID"] }] },
          }),
        },
      ],
      budget,
      (data) => validateTopicRows(data, chunks, pageTitle, headings),
      signal,
    );
    // 与 K0 同一套阶梯：截断先换非零温度重试，仍不行就截短输入（少抽几个也好过整页归零）。
    const first = await run(payload, 2500).catch((err) => {
      if (!(err instanceof KnowledgeTruncationError) || payload.length <= 10) throw err;
      return run(payload.slice(0, 12), 1800);
    });
    return {
      topics: first.value,
      selectedChunks: selected.length,
      usage: { inputTokens: first.usage.inputTokens, outputTokens: first.usage.outputTokens },
    };
  }

  private async call<T>(
    messages: Array<{ role: "system" | "user"; content: string }>,
    maxTokens: number,
    validate: (data: unknown) => T,
    signal?: AbortSignal,
  ): Promise<{ value: T; usage: { inputTokens: number; outputTokens: number } }> {
    let lastError: Error | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const result = await jsonCompletion({
          url: `${this.route.apiBaseUrl.replace(/\/$/, "")}/chat/completions`,
          apiKey: this.route.apiKey,
          model: this.route.model,
          messages,
          maxTokens: attempt === 0 ? maxTokens : Math.ceil(maxTokens / 2),
          reasoningEffort: typeof this.route.params.reasoning_effort === "string" ? this.route.params.reasoning_effort : undefined,
          temperature: attempt === 0 ? numberParam(this.route.params.temperature) : (numberParam(this.route.params.temperature_retry) ?? 0.4),
          frequencyPenalty: numberParam(this.route.params.frequency_penalty),
          signal,
        });
        return {
          value: validate(result.data),
          usage: { inputTokens: result.usage.inputTokens ?? 0, outputTokens: result.usage.outputTokens ?? 0 },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        lastError = err instanceof KnowledgeTruncationError
          ? new KnowledgeTruncationError(`话题抽取失败：${message}`)
          : new Error(`话题抽取失败：${message}`);
        if (signal?.aborted) break;
      }
    }
    throw lastError ?? new Error("话题抽取未执行");
  }
}

function numberParam(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
