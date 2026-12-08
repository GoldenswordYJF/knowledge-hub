#!/usr/bin/env python3
"""随手贴 S0 验收（WSL 内运行）：python3 tools/probe-sticky-inbox.py [apiBase]
覆盖：收件箱空间幂等创建、每用户隔离、归档自动恢复、页列表 sort=created 游标、默认排序不变、清理收口。"""
import json
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path

BASE = (sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:4000").rstrip("/")
ROOT = Path(__file__).resolve().parents[1]
API_DIR = ROOT / "apps" / "api"
ADMIN_EMAIL = "admin@kh.local"
ADMIN_PASSWORD = "change_me_admin"
TEMP_PASSWORD = "ProbeInbox!2026"
USER_ID = str(uuid.uuid4())
EMAIL = f"probe-inbox-{USER_ID[:8]}@kh.local"
PASS = 0
FAIL = 0
ADMIN_INBOX = None
TEMP_INBOX = None
NOTE_IDS = []


def psql(sql):
    result = subprocess.run(
        ["docker", "exec", "kh-pg", "psql", "-q", "-tA", "-U", "kh", "-d", "kh", "-c", sql],
        check=True, text=True, capture_output=True,
    )
    return result.stdout.strip()


def redis(*args):
    return subprocess.run(
        ["docker", "exec", "kh-redis", "redis-cli", "-n", "0", *args],
        check=True, text=True, capture_output=True,
    ).stdout.strip()


def clear_rate_keys():
    cursor = "0"
    keys = []
    while True:
        lines = redis("SCAN", cursor, "MATCH", "kh:login-rate:*", "COUNT", "100").splitlines()
        if not lines:
            break
        cursor = lines[0]
        keys.extend(lines[1:])
        if cursor == "0":
            break
    if keys:
        redis("DEL", *keys)


def request(method, path, body=None, cookies=None, headers=None):
    hdrs = dict(headers or {})
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        hdrs.setdefault("Content-Type", "application/json")
    if cookies:
        hdrs["Cookie"] = "; ".join(f"{k}={v}" for k, v in cookies.items())
    req = urllib.request.Request(BASE + path, data=data, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(req, timeout=20) as response:
            raw = response.read()
            return response.status, response.headers, raw
    except urllib.error.HTTPError as error:
        return error.code, error.headers, error.read()


def call(method, path, **kwargs):
    status, headers, raw = request(method, path, **kwargs)
    try:
        payload = json.loads(raw) if raw else None
    except json.JSONDecodeError:
        payload = raw.decode(errors="replace")
    return status, headers, payload


def login_cookie(email, password):
    clear_rate_keys()
    status, headers, payload = call("POST", "/api/v1/auth/login", body={"email": email, "password": password})
    assert status == 200, (status, payload)
    cookies = {}
    for value in headers.get_all("Set-Cookie", []):
        pair = value.split(";", 1)[0].strip()
        if "=" in pair:
            key, val = pair.split("=", 1)
            cookies[key] = val
    assert "kh_session" in cookies and "kh_csrf" in cookies, cookies
    return cookies


def authed(cookie, method, path, body=None):
    return call(method, path, body=body, cookies=cookie, headers={"X-CSRF-Token": cookie["kh_csrf"]})


def check(test_id, name, fn):
    global PASS, FAIL
    try:
        detail = fn()
        print(f"PASS  {test_id}  {name}" + (f" | {detail}" if detail else ""))
        PASS += 1
    except Exception as error:
        print(f"FAIL  {test_id}  {name} | {type(error).__name__}: {error}")
        FAIL += 1


def setup():
    clear_rate_keys()
    for _ in range(120):
        if call("GET", "/health")[0] == 200:
            break
        time.sleep(1)
    else:
        raise RuntimeError("API not ready")
    password_hash = subprocess.run(
        ["node", "-e", "require('argon2').hash(process.argv[1]).then(console.log)", TEMP_PASSWORD],
        cwd=API_DIR, check=True, text=True, capture_output=True,
    ).stdout.strip()
    psql(
        "INSERT INTO users (id,email,name,password_hash,is_system_admin,kind,status) VALUES "
        f"('{USER_ID}','{EMAIL}','随手贴探针','{password_hash}',false,'member','active')"
    )


def cleanup():
    clear_rate_keys()
    try:
        if TEMP_INBOX:
            psql(f"DELETE FROM spaces WHERE id='{TEMP_INBOX}'::uuid")
    finally:
        psql(f"DELETE FROM users WHERE id='{USER_ID}' AND email='{EMAIL}'")


def main():
    global ADMIN_INBOX, TEMP_INBOX
    setup()
    admin = login_cookie(ADMIN_EMAIL, ADMIN_PASSWORD)
    temp = login_cookie(EMAIL, TEMP_PASSWORD)

    def s01():
        _, _, me = authed(admin, "GET", "/api/v1/auth/me")
        admin_id = me["user"]["id"]
        status, _, box = authed(admin, "POST", "/api/v1/spaces/inbox")
        assert status in (200, 201), (status, box)
        assert box["name"] == "随手贴", box
        assert box["slug"] == f"inbox-{admin_id}", (box["slug"], admin_id)
        global ADMIN_INBOX
        ADMIN_INBOX = box["id"]
        return f"id={box['id'][:8]} slug={box['slug'][:14]}… myRole={box.get('myRole')}"

    def s02():
        status, _, again = authed(admin, "POST", "/api/v1/spaces/inbox")
        assert status in (200, 201) and again["id"] == ADMIN_INBOX, (status, again)
        return "幂等：同 id"

    def s03():
        status, _, box = authed(temp, "POST", "/api/v1/spaces/inbox")
        assert status in (200, 201), (status, box)
        assert box["id"] != ADMIN_INBOX, box
        assert box["slug"] == f"inbox-{USER_ID}", box
        global TEMP_INBOX
        TEMP_INBOX = box["id"]
        return f"另一用户独立空间 id={box['id'][:8]}"

    def s03b():
        status, _, page = authed(temp, "POST", "/api/v1/pages", {
            "spaceId": TEMP_INBOX, "title": "B 的便签", "type": "note",
            "content": {"markdown": "非管理员成员的随手贴"},
        })
        assert status in (200, 201), (status, page)
        status2, _, body = authed(temp, "GET", f"/api/v1/spaces/{TEMP_INBOX}/pages?flat=1&sort=created&limit=5")
        assert status2 == 200 and [x["title"] for x in body["items"]] == ["B 的便签"], (status2, body)
        status3, _, body3 = authed(temp, "GET", f"/api/v1/spaces/{TEMP_INBOX}/pages?flat=1&limit=5")
        assert status3 == 200 and [x["title"] for x in body3["items"]] == ["B 的便签"], (status3, body3)
        authed(temp, "POST", f"/api/v1/spaces/{TEMP_INBOX}/pages/bulk-delete", {"ids": [page["id"]]})
        status4, _, purged = authed(temp, "POST", "/api/v1/pages/bulk-purge", {"ids": [page["id"]]})
        assert status4 in (200, 201) and purged["deletedPages"] == 1, (status4, purged)
        return "成员（非管理员）默认与 created 排序均可用；便签已清除"

    def s04():
        status, _, body = authed(temp, "GET", f"/api/v1/spaces/{ADMIN_INBOX}/pages?flat=1")
        assert status == 200 and body["items"] == [], (status, body)
        status2, _, _ = authed(temp, "GET", f"/api/v1/spaces/{ADMIN_INBOX}")
        assert status2 in (403, 404), status2
        return f"非成员：页列表空 + 空间 {status2}"

    def s05():
        for i in (1, 2, 3):
            status, _, page = authed(admin, "POST", "/api/v1/pages", {
                "spaceId": ADMIN_INBOX, "title": f"S0 探针-{i}", "type": "note",
                "content": {"markdown": f"随手贴时间序探针 {i}"},
            })
            assert status in (200, 201), (status, page)
            NOTE_IDS.append(page["id"])
            time.sleep(0.35)
        return f"3 条便签 {[x[:8] for x in NOTE_IDS]}"

    def s06():
        status, _, body = authed(admin, "GET", f"/api/v1/spaces/{ADMIN_INBOX}/pages?flat=1&sort=created&limit=2")
        assert status == 200, (status, body)
        titles = [x["title"] for x in body["items"]]
        assert titles == ["S0 探针-3", "S0 探针-2"], titles
        assert body["hasMore"] is True and body["nextCursor"], body
        global CURSOR, PAGE1_IDS
        CURSOR = body["nextCursor"]
        PAGE1_IDS = [x["id"] for x in body["items"]]
        return f"第1页={titles} hasMore=true"

    def s07():
        status, _, body = authed(
            admin, "GET",
            f"/api/v1/spaces/{ADMIN_INBOX}/pages?flat=1&sort=created&limit=2&cursor={CURSOR}",
        )
        assert status == 200, (status, body)
        titles = [x["title"] for x in body["items"]]
        assert titles == ["S0 探针-1"], titles
        assert body["hasMore"] is False, body
        ids = [x["id"] for x in body["items"]]
        assert not set(ids) & set(PAGE1_IDS), f"游标重叠 ids={ids}"
        assert set(ids) | set(PAGE1_IDS) == set(NOTE_IDS), "翻页遗漏"
        return f"第2页={titles} 无重复无遗漏"

    def s08():
        status, _, body = authed(admin, "GET", f"/api/v1/spaces/{ADMIN_INBOX}/pages?flat=1&limit=10")
        assert status == 200, (status, body)
        assert [x["title"] for x in body["items"]][:3] == ["S0 探针-1", "S0 探针-2", "S0 探针-3"], body["items"]
        return "默认排序（position,id）未变"

    def s09():
        status, _, body = authed(admin, "GET", f"/api/v1/spaces/{ADMIN_INBOX}/pages?flat=1&sort=bogus")
        assert status == 400 and body["error"]["code"] == "VALIDATION_ERROR", (status, body)
        return "非法 sort → 400 VALIDATION_ERROR"

    def s10():
        status, _, _ = authed(admin, "PATCH", f"/api/v1/spaces/{ADMIN_INBOX}", {"status": "archived"})
        assert status == 200, status
        status2, _, box = authed(admin, "POST", "/api/v1/spaces/inbox")
        assert status2 in (200, 201) and box["id"] == ADMIN_INBOX and not box.get("archivedAt"), (status2, box)
        return "归档后再次打开随手贴 → 自动恢复"

    def s11():
        status, _, body = authed(admin, "POST", f"/api/v1/spaces/{ADMIN_INBOX}/pages/bulk-delete", {"ids": NOTE_IDS})
        assert status in (200, 201), (status, body)
        status2, _, purged = authed(admin, "POST", "/api/v1/pages/bulk-purge", {"ids": NOTE_IDS})
        assert status2 in (200, 201) and purged["deletedPages"] == 3, (status2, purged)
        status3, _, left = authed(admin, "GET", f"/api/v1/spaces/{ADMIN_INBOX}/pages?flat=1&sort=created&limit=5")
        assert status3 == 200 and left["items"] == [], (status3, left)
        return f"探针便签已物理清除 deletedPages={purged['deletedPages']}"

    def s12():
        cleanup()
        status, _, _ = call("POST", "/api/v1/auth/login", body={"email": EMAIL, "password": TEMP_PASSWORD})
        assert status in (401, 400, 429), status
        left = psql(f"SELECT count(*) FROM users WHERE id='{USER_ID}'")
        assert left == "0", left
        return "临时用户与空间已清理"

    check("S0-01", "随手贴空间创建（名称/归属 slug）", s01)
    check("S0-02", "重复调用幂等返回同一空间", s02)
    check("S0-03", "第二个用户拿到自己的独立空间", s03)
    check("S0-03b", "非管理员成员：列表两排序路径", s03b)
    check("S0-04", "非成员看不到他人随手贴（页空 + 空间 404）", s04)
    check("S0-05", "创建 3 条便签", s05)
    check("S0-06", "sort=created 第一页按创建时间倒序", s06)
    check("S0-07", "created 游标翻页无重复无遗漏", s07)
    check("S0-08", "默认排序行为不变", s08)
    check("S0-09", "非法 sort 校验", s09)
    check("S0-10", "归档后打开随手贴自动恢复", s10)
    check("S0-11", "探针便签清理收口", s11)
    check("S0-12", "临时用户/空间清理", s12)
    print(f"\nPASS={PASS} FAIL={FAIL}")
    return 0 if FAIL == 0 else 1


CURSOR = ""
PAGE1_IDS = []
if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as error:
        print(f"FATAL {type(error).__name__}: {error}")
        try:
            cleanup()
        except Exception:
            pass
        sys.exit(2)
