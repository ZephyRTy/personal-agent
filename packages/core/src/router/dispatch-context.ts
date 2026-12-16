import { createHmac } from "node:crypto";
import type {
  AssistantMessageRecord,
  CommandRouteResult,
  PermissionLevel,
} from "@personal-agent/shared";

type Preview = Extract<CommandRouteResult, { action: "context_preview" }>;
const ordinal =
  /第\s*([一二三四五六七八九十\d]+(?:\s*[、,，和及与]\s*第?\s*[一二三四五六七八九十\d]+)*)\s*(?:[条点项]|个(?:问题|需求|建议|方案|$))/;
export const requestsResult = /(?:基于|根据|按照|刚才|上次|上面|这份|之前).{0,10}(?:分析|结论|结果|报告|回答)|^(?:请|帮我)?(?:出|写|生成)(?:一个|一份)?分析文档/;
const resultWrite = /(?:出|写|生成|保存).{0,6}文档|实现|开发|修复|写入|修改/;
const planOnly = /方案|规划|计划|分析|梳理|总结|评估|评审|建议|\bplan\b/i;

export function independentRequest(text: string) {
  return /(?:不(?:要)?(?:引用|参考|使用|联系)前文|忽略(?:上文|前文|历史)|换个话题|新话题)/.test(
    text,
  );
}

export function referencesHistory(text: string) {
  if (independentRequest(text)) return false;
  return (
    /(?:上述|上面(?:的|这)|前面(?:的|这)|上文|刚才|刚刚|前述|以上(?:的|问题|几)|上面|上条|上一条|前面提到|这些问题|那几个问题|这几[点条项]|这[一二三四五六七八九十\d]+[点条项个]|按此|照此|基于此|针对这|就按这|the above|these issues)/i.test(
      text,
    ) ||
    ordinal.test(text) ||
    /^(?:请|麻烦|帮我|你|那|先|只|再|给我|做|给|出|写|生成|制定|整理|提供|设计|一下|一份|一个|个|份|详细的?|具体的?|实施|开发|解决|整改|执行|产品|技术|规划|\s)*(?:方案|规划|计划|分析一下|总结一下|做一下|实施一下|给个建议)[吧。！!？?]*$/.test(
      text,
    )
  );
}

function numberOf(value: string) {
  if (/^\d+$/.test(value)) return Number(value);
  const digits = "零一二三四五六七八九";
  if (value.includes("十")) {
    const [a, b] = value.split("十");
    return (a ? digits.indexOf(a) : 1) * 10 + (b ? digits.indexOf(b) : 0);
  }
  return digits.indexOf(value);
}

function pickItems(text: string, original: string) {
  const selection = ordinal.exec(text);
  if (!selection) return { excerpt: original };
  const ids = selection[1].split(/\s*[、,，和及与]\s*第?\s*/).map(numberOf);
  const marks = [
    ...original.matchAll(
      /(?:^|\n|\s)([一二三四五六七八九十\d]+)[.、．)）](?!\d)/g,
    ),
  ];
  const items = ids.map((id) => {
    const found = marks.filter((m) => numberOf(m[1]) === id);
    if (found.length !== 1) return null;
    const m = found[0];
    return original.slice(m.index, marks[marks.indexOf(m) + 1]?.index).trim();
  });
  return items.includes(null)
    ? {
        excerpt: "",
        warning: "找不到唯一对应的编号，请选择其他来源或明确写出要处理的内容。",
      }
    : { excerpt: items.join("\n") };
}

export function buildContextPreview(
  messages: (Pick<AssistantMessageRecord, 'id' | 'createdAt' | 'projectId' | 'inputText'> & { result?: AssistantMessageRecord['result'] })[],
  text: string,
  readOnly: boolean,
  secret: Buffer,
  binding: string,
  restricts: (text: string) => boolean,
): Preview {
  const planning =
    !(messages.some(m => !m.result) && resultWrite.test(text)) && planOnly.test(text) && !/实施并|并实现|并开发|并修改/.test(text);
  const objective = planning
    ? text +
      "。请针对引用的问题逐项给出建议和验收方法。仅在回复中交付，不修改文件、不提交、不推送。"
    : text;
  const sources = messages.map((m) => {
    const original = m.inputText.trim();
    const { excerpt, warning } = pickItems(text, original);
    const permLevel: PermissionLevel =
      readOnly ||
      planning ||
      (m.result ? restricts(original) : !resultWrite.test(text)) ||
      (m.result?.action === "task_created" &&
        m.result.task.permLevel === "read_only") ||
      (m.result && !/实现|开发|修复|改动|修改|编写|写入|implement|fix/i.test(text))
        ? "read_only"
        : "worktree_write";
    const digest = createHmac("sha256", secret)
      .update(
        JSON.stringify([
          binding,
          m.id,
          m.projectId,
          m.createdAt,
          original,
          objective,
          permLevel,
        ]),
      )
      .digest("hex");
    return {
      sourceId: m.id,
      createdAt: m.createdAt,
      original,
      excerpt,
      warning,
      objective,
      permLevel,
      digest,
    };
  });
  return { action: "context_preview", deduplicated: false, sources };
}
