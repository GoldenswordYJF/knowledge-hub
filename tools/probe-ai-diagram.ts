import assert from "node:assert/strict";
import { DocumentDiagramService } from "../apps/api/src/ai/document-diagram.service";
import { sanitizeSvgDiagram, SvgValidationError } from "../apps/api/src/ai/svg-diagram";
import { GateError } from "../apps/api/src/model/gate-error";
import { validate } from "class-validator";
import { plainToInstance } from "class-transformer";
import { GenerateDiagramDto } from "../apps/api/src/ai/document-diagram.dto";

const PAGE_ID = "00000000-0000-4000-8000-000000000701";
const USER_ID = "00000000-0000-4000-8000-000000000703";
const VALID = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 700"><defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="#334155"/></marker></defs><rect x="80" y="260" width="260" height="140" rx="18" fill="#dbeafe" stroke="#2563eb" stroke-width="3"/><text x="210" y="335" text-anchor="middle" font-size="28" font-family="Microsoft YaHei" font-weight="bold">输入</text><line x1="340" y1="330" x2="520" y2="330" stroke="#334155" stroke-width="3" marker-end="url(#arrow)"/><rect x="520" y="260" width="260" height="140" rx="18" fill="#dcfce7" stroke="#16a34a" stroke-width="3"/><text x="650" y="335" text-anchor="middle" font-size="28">处理</text></svg>`;

function mustReject(input: string): void {
  assert.throws(() => sanitizeSvgDiagram(input), SvgValidationError);
}

async function main(): Promise<void> {
  const checks: string[] = [];
  const clean = sanitizeSvgDiagram(`\`\`\`svg\n${VALID}\n\`\`\``);
  assert.match(clean, /<svg/);
  assert.match(clean, /输入/);
  checks.push("R-675 svg_valid_vector_and_local_marker");

  const attrs = sanitizeSvgDiagram(VALID.replace("<rect ", "<rect onclick=\"alert(1)\" style=\"fill:red\" href=\"https://evil.invalid\" "));
  assert.doesNotMatch(attrs, /onclick|style=|href=/);
  checks.push("R-676 svg_events_css_external_attrs_removed");
  mustReject(VALID.replace("<defs>", "<script>alert(1)</script><defs>"));
  mustReject(VALID.replace("<defs>", "<foreignObject><iframe/></foreignObject><defs>"));
  mustReject(VALID.replace("<defs>", "<style>@import url(https://evil.invalid)</style><defs>"));
  checks.push("R-677 svg_active_content_rejected");
  mustReject(`<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect width="1" height="1"/></svg>`);
  mustReject(`<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect width="1" height="1"/></svg>`);
  checks.push("R-678 svg_dtd_entities_pi_rejected");
  mustReject(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><text>no shapes</text></svg>`);
  mustReject(`<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>`);
  mustReject(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect width="1" height="1"/></svg>`.repeat(20000));
  checks.push("R-679 svg_shape_viewbox_size_validation");
  mustReject(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">${"<g>".repeat(40)}<rect width="10" height="10"/>${"</g>".repeat(40)}</svg>`);
  mustReject(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">${"<rect width=\"1\" height=\"1\"/>".repeat(1501)}</svg>`);
  checks.push("R-680 svg_depth_node_limits");

  let page: Record<string, unknown> = { id: PAGE_ID, spaceId: PAGE_ID, title: "测试文档", type: "note", revision: 2, deletedAt: null };
  let aclError: Error | null = null;
  const aclCalls: string[] = [];
  const purposes: string[] = [];
  const puts: Array<{ key: string; body: Buffer }> = [];
  const links: unknown[] = [];
  let objectLookups = 0;
  let storedObject: Record<string, unknown> | null = null;
  let fetchCalls = 0;
  let output = VALID;
  let assistUnset = false;
  let gateFailure: GateError | null = null;

  const rawCalls: string[] = [];
  const prisma = {
    $transaction: async (fn: any) => fn(prisma),
    $executeRaw: async (strings: TemplateStringsArray) => { rawCalls.push(String(strings)); return 1; },
    page: { findUnique: async () => page },
    object: {
      findUnique: async () => { objectLookups += 1; return storedObject; },
      upsert: async ({ create }: any) => { storedObject = create; return create; },
    },
    pageObject: { upsert: async (args: unknown) => { links.push(args); return args; } },
  };
  const acl = {
    assertCan: async (_user: unknown, _pageId: string, level: string) => {
      aclCalls.push(level);
      if (aclError) throw aclError;
      return "editor";
    },
  };
  const route = { providerId: "p", providerName: "local", baseUrl: "http://model.local", apiBaseUrl: "http://model.local/v1", kind: "chat", model: "diagram-test", params: { reasoning_effort: "high", max_tokens: 1500 }, cloud: false };
  const gateway = {
    resolve: async (_scopeType: string, _scopeId: string, purpose: string) => {
      purposes.push(purpose);
      if (gateFailure) throw gateFailure;
      if (purpose === "assist" && assistUnset) throw new GateError("MODEL_ROUTE_UNSET");
      return route;
    },
  };
  const storage = { put: async (key: string, body: Buffer) => { puts.push({ key, body }); } };
  const service = new DocumentDiagramService(prisma as any, acl as any, gateway as any, storage as any);
  const user = { id: USER_ID, email: "probe@kh.local", name: "probe", isSystemAdmin: false, kind: "member" };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    fetchCalls += 1;
    assert.equal(String(url), "http://model.local/v1/chat/completions");
    const payload = JSON.parse(String(init?.body));
    assert.equal(payload.model, "diagram-test");
    assert.equal(payload.reasoning_effort, "none");
    assert.equal(payload.max_tokens, 3000);
    const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: output } }] })}\n\ndata: [DONE]\n\n`;
    return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;

  try {
    const validDto = plainToInstance(GenerateDiagramDto, { pageId: PAGE_ID, prompt: "画一个流程图", selectedText: "选中文本", revision: 2 });
    assert.equal((await validate(validDto)).length, 0);
    const oversizedDto = plainToInstance(GenerateDiagramDto, { pageId: PAGE_ID, prompt: "x", selectedText: "x".repeat(12001), revision: 2 });
    assert.ok((await validate(oversizedDto)).some((error) => error.property === "selectedText"));
    const generated = await service.generate(user, { pageId: PAGE_ID, prompt: "画一个流程图", revision: 2 }, new AbortController().signal);
    assert.match(generated.svg, /<svg/);
    assert.equal(objectLookups, 0);
    assert.deepEqual(aclCalls, ["editor"]);
    checks.push("R-681 generate_acl_revision_no_object_until_insert");

    assistUnset = true;
    await service.generate({ ...user, id: "00000000-0000-4000-8000-000000000704" }, { pageId: PAGE_ID, prompt: "画架构图", revision: 2 }, new AbortController().signal);
    assert.deepEqual(purposes.slice(-2), ["assist", "chat"]);
    assistUnset = false;
    checks.push("R-682 assist_route_falls_back_only_when_unset");

    const beforeGateFetch = fetchCalls;
    gateFailure = new GateError("CLOUD_MODEL_UNAPPROVED", "not approved");
    await assert.rejects(() => service.generate({ ...user, id: "00000000-0000-4000-8000-000000000705" }, { pageId: PAGE_ID, prompt: "x", revision: 2 }, new AbortController().signal), (err: any) => err?.response?.code === "CLOUD_MODEL_UNAPPROVED");
    assert.equal(fetchCalls, beforeGateFetch);
    gateFailure = null;
    checks.push("R-683 cloud_approval_failure_not_bypassed");

    const beforeRevisionFetch = fetchCalls;
    await assert.rejects(() => service.generate(user, { pageId: PAGE_ID, prompt: "x", revision: 1 }, new AbortController().signal), (err: any) => err?.response?.code === "CONFLICT" || err?.response?.message?.includes?.("文档已更新") || err?.message?.includes?.("文档已更新"));
    assert.equal(fetchCalls, beforeRevisionFetch);
    page = { ...page, type: "file" };
    await assert.rejects(() => service.generate({ ...user, id: "00000000-0000-4000-8000-000000000706" }, { pageId: PAGE_ID, prompt: "x", revision: 2 }, new AbortController().signal));
    page = { ...page, type: "note" };
    checks.push("R-684 revision_race_and_note_only_guard");

    await assert.rejects(() => service.generate({ ...user, id: "00000000-0000-4000-8000-000000000707", kind: "guest" }, { pageId: PAGE_ID, prompt: "x", revision: 2 }, new AbortController().signal));
    aclError = new Error("页面无权限");
    const beforeAclFetch = fetchCalls;
    await assert.rejects(() => service.generate({ ...user, id: "00000000-0000-4000-8000-000000000708" }, { pageId: PAGE_ID, prompt: "x", revision: 2 }, new AbortController().signal));
    assert.equal(fetchCalls, beforeAclFetch);
    aclError = null;
    checks.push("R-685 guest_and_acl_denied_before_model");

    output = VALID.replace("<defs>", "<script>alert(1)</script><defs>");
    await assert.rejects(() => service.generate({ ...user, id: "00000000-0000-4000-8000-000000000709" }, { pageId: PAGE_ID, prompt: "x", revision: 2 }, new AbortController().signal), (err: any) => err?.response?.code === "INVALID_DIAGRAM");
    output = VALID;
    checks.push("R-686 malicious_model_svg_rejected");

    const stored = await service.store(user, { pageId: PAGE_ID, revision: 2, svg: VALID });
    assert.equal(stored.objectId, storedObject?.id);
    assert.equal(puts.length, 1);
    assert.match(puts[0]!.key, /^diagrams\/[0-9a-f]{2}\/[0-9a-f]{2}\/[0-9a-f]{64}-[0-9a-f-]+\.svg$/);
    assert.equal(storedObject?.mime, "image/svg+xml");
    assert.equal(storedObject?.kind, "attachment");
    assert.equal(links.length, 1);
    assert.equal((links[0] as any).create.role, "attachment");
    assert.ok(rawCalls.some((sql) => sql.includes("pg_advisory_xact_lock")));
    const firstObjectId = stored.objectId;
    await service.store(user, { pageId: PAGE_ID, revision: 2, svg: VALID });
    assert.equal(stored.objectId, firstObjectId);
    assert.equal(puts.length, 2);
    assert.equal(links.length, 2);
    checks.push("R-687 store_sanitized_content_addressed_attachment");

    page = { ...page, revision: 3 };
    const putsBefore = puts.length;
    await assert.rejects(() => service.store(user, { pageId: PAGE_ID, revision: 2, svg: VALID }));
    assert.equal(puts.length, putsBefore);
    page = { ...page, revision: 2 };
    await assert.rejects(() => service.store(user, { pageId: PAGE_ID, revision: 2, svg: VALID.replace("<defs>", "<script>x</script><defs>") }));
    assert.equal(puts.length, putsBefore);
    checks.push("R-688 store_revalidates_revision_and_svg");

    console.log(`AI diagram probe: ${checks.length}/${checks.length}`);
    for (const check of checks) console.log(`  PASS ${check}`);
  } finally {
    globalThis.fetch = originalFetch;
    await (service as any).prisma?.$disconnect?.();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
