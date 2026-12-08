import assert from "node:assert/strict";

const base = process.argv[2] ?? "http://127.0.0.1:5173";
const root = await fetch(`${base}/`);
assert.equal(root.status, 200);
assert.match(root.headers.get("content-type") ?? "", /text\/html/);
console.log("PASS R-699 static_root_served");

const malformed = await fetch(`${base}/%`);
assert.equal(malformed.status, 400);
console.log("PASS R-700 malformed_path_returns_400");

// T0 起「带扩展名的路径缺失就真 404」（不拿 index.html 伪装 200，否则离线资产缺件测不出来），
// 编码父路径归一化后被夹在 dist 内，判据从「回 SPA 壳」改成「既不泄露仓库文件、也不假装是页面」。
const traversal = await fetch(`${base}/%2e%2e%2fpackage.json`);
assert.equal(traversal.status, 404);
assert.doesNotMatch(await traversal.text(), /"(name|dependencies|packageManager)"\s*:/);
console.log("PASS R-701 encoded_parent_path_does_not_expose_files");

const double_up = await fetch(`${base}/..%2f..%2fapps%2fweb%2fpackage.json`);
assert.equal(double_up.status, 404);
console.log("PASS R-702 multi_step_traversal_still_404");

// 无扩展名的前端路由仍要回 SPA 壳，否则 /pages/:id 刷新即死。
const spa = await fetch(`${base}/nonexistent-spa-route`, { headers: { accept: "text/html" } });
assert.equal(spa.status, 200);
assert.match(spa.headers.get("content-type") ?? "", /text\/html/);
assert.match(await spa.text(), /<!doctype html>/i);
console.log("PASS R-703 extensionless_route_falls_back_to_index");
