#!/usr/bin/env python3
"""WSL 内运行：python3 tools/probe-admin-users.py [apiBase]"""
import json
import os
import subprocess
import sys
import time
import traceback
import urllib.error
import urllib.request
import uuid

BASE = (sys.argv[1] if len(sys.argv) > 1 else os.environ.get("KH_BASE", "http://127.0.0.1:4000")).rstrip("/")
ADMIN_EMAIL = "admin@kh.local"
ADMIN_PASSWORD = "change_me_admin"
PASSWORD = "ProbeAdmin!2026"
NEW_PASSWORD = "ProbeAdmin!2027"
RUN = uuid.uuid4().hex[:12]
EMAIL = f"probe-admin-{RUN}@kh.local"
NEW_EMAIL = f"probe-admin-new-{RUN}@kh.local"
BLOCK_EMAIL = f"probe-block-{RUN}@kh.local"
USER_IDS = []
SPACE_IDS = []
PASS = 0
FAIL = 0


def psql(sql):
    return subprocess.run(
        ["docker", "exec", "kh-pg", "psql", "-q", "-tA", "-U", "kh", "-d", "kh", "-c", sql],
        check=True, text=True, capture_output=True,
    ).stdout.strip()


def clear_rate_keys():
    cursor = "0"
    keys = []
    while True:
        lines = subprocess.run(
            ["docker", "exec", "kh-redis", "redis-cli", "-n", "0", "SCAN", cursor, "MATCH", "kh:login-rate:*", "COUNT", "100"],
            check=True, text=True, capture_output=True,
        ).stdout.splitlines()
        if not lines:
            break
        cursor = lines[0]
        keys.extend(lines[1:])
        if cursor == "0":
            break
    if keys:
        subprocess.run(["docker", "exec", "kh-redis", "redis-cli", "-n", "0", "DEL", *keys], check=True, capture_output=True)


def headers_of(headers):
    result = dict(headers)
    cookies = headers.get_all("Set-Cookie", [])
    if cookies:
        result["Set-Cookie"] = cookies
    return result


def request(method, path, body=None, token=None, cookies=None, headers=None):
    hdrs = dict(headers or {})
    data = None
    if body is not None:
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        hdrs.setdefault("Content-Type", "application/json")
    if token:
        hdrs["Authorization"] = f"Bearer {token}"
    if cookies:
        hdrs["Cookie"] = "; ".join(f"{k}={v}" for k, v in cookies.items())
    req = urllib.request.Request(BASE + path, data=data, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(req, timeout=20) as response:
            return response.status, headers_of(response.headers), response.read()
    except urllib.error.HTTPError as error:
        return error.code, headers_of(error.headers), error.read()


def call(method, path, **kwargs):
    status, headers, raw = request(method, path, **kwargs)
    try:
        payload = json.loads(raw) if raw else None
    except json.JSONDecodeError:
        payload = raw.decode(errors="replace")
    return status, headers, payload


def login(email, password):
    clear_rate_keys()
    status, headers, payload = call("POST", "/api/v1/auth/login", body={"email": email, "password": password})
    assert status == 200, (status, payload)
    cookies = {}
    for value in headers.get("Set-Cookie", []):
        pair = value.split(";", 1)[0]
        key, val = pair.split("=", 1)
        cookies[key] = val
    assert "kh_session" in cookies and "kh_csrf" in cookies
    return cookies


def admin_call(method, path, cookie, body=None):
    return call(method, path, cookies=cookie, headers={"X-CSRF-Token": cookie["kh_csrf"]}, body=body)


def create_user(cookie, email, password=PASSWORD, name="管理员探针用户", **extra):
    status, _, payload = admin_call("POST", "/api/v1/admin/users", cookie, {
        "name": name, "email": email, "password": password, **extra,
    })
    assert status == 201, (status, payload)
    USER_IDS.append(payload["id"])
    return payload


def check(test_id, name, fn):
    global PASS, FAIL
    try:
        detail = fn()
        print(f"PASS  {test_id}  {name}" + (f" | {detail}" if detail else ""))
        PASS += 1
    except Exception as error:
        print(f"FAIL  {test_id}  {name} | {type(error).__name__}: {error}")
        traceback.print_exc()
        FAIL += 1


def cleanup():
    clear_rate_keys()
    if SPACE_IDS:
        ids = ",".join(f"'{value}'" for value in SPACE_IDS)
        psql(f"DELETE FROM spaces WHERE id IN ({ids})")
    if USER_IDS:
        ids = ",".join(f"'{value}'" for value in USER_IDS)
        psql(f"DELETE FROM users WHERE id IN ({ids}) AND (email LIKE 'probe-admin-%@kh.local' OR email LIKE 'probe-block-%@kh.local')")


def main():
    for _ in range(180):
        try:
            if call("GET", "/api/v1/health")[0] == 200:
                break
        except Exception:
            pass
        time.sleep(1)
    else:
        raise RuntimeError(f"API not ready: {BASE}")
    admin = login(ADMIN_EMAIL, ADMIN_PASSWORD)
    admin_id = call("GET", "/api/v1/auth/me", cookies=admin)[2]["user"]["id"]
    user = create_user(admin, EMAIL)
    member = login(EMAIL, PASSWORD)
    csrf = member["kh_csrf"]

    def a01():
        assert user["kind"] == "member" and user["isSystemAdmin"] is False and user["status"] == "active"
        assert "passwordHash" not in user
        listed = admin_call("GET", "/api/v1/admin/users", admin)
        assert listed[0] == 200 and any(row["id"] == user["id"] for row in listed[2])
        return "create/list + safe member profile"

    def a02():
        status, _, payload = admin_call("POST", "/api/v1/admin/users", admin, {"name": "重复", "email": EMAIL, "password": PASSWORD})
        assert status == 409 and payload["error"]["code"] == "EMAIL_IN_USE"

    def a03():
        status, _, _ = admin_call("POST", "/api/v1/admin/users", admin, {"name": "弱密码", "email": f"weak-{RUN}@kh.local", "password": "short"})
        assert status == 400
        status, _, _ = admin_call("POST", "/api/v1/admin/users", admin, {"name": "越权", "email": f"role-{RUN}@kh.local", "password": PASSWORD, "isSystemAdmin": True})
        assert status == 400

    def a04():
        assert call("GET", "/api/v1/admin/users", cookies=member)[0] == 403
        assert call("GET", f"/api/v1/admin/users/{user['id']}", cookies=member)[0] == 403
        assert call("POST", "/api/v1/admin/users", cookies=member, headers={"X-CSRF-Token": csrf}, body={"name": "x", "email": f"x-{RUN}@kh.local", "password": PASSWORD})[0] == 403

    def a05():
        status, _, payload = admin_call("GET", f"/api/v1/admin/users/{user['id']}", admin)
        assert status == 200 and payload["name"] == user["name"]
        assert "passwordHash" not in payload and payload["usage"]["canDelete"] is True
        assert payload["usage"]["sessions"] >= 1
        return "detail + usage"

    def a06():
        status, _, payload = admin_call("PATCH", f"/api/v1/admin/users/{user['id']}", admin, {"name": "已改名探针"})
        assert status == 200 and payload == {"id": user["id"], "status": "active"}
        detail = admin_call("GET", f"/api/v1/admin/users/{user['id']}", admin)[2]
        assert detail["name"] == "已改名探针"

    def a07():
        status, _, _ = admin_call("PATCH", f"/api/v1/admin/users/{user['id']}", admin, {})
        assert status == 400, ("empty", status)
        status, _, _ = admin_call("PATCH", f"/api/v1/admin/users/{user['id']}", admin, {"name": None})
        assert status == 400, ("null", status)
        for method in ("GET", "PATCH", "DELETE"):
            status, _, _ = admin_call(method, "/api/v1/admin/users/not-a-uuid", admin, {} if method == "PATCH" else None)
            assert status == 400, (method, status)

    def a08():
        status, _, _ = admin_call("PATCH", f"/api/v1/admin/users/{admin_id}", admin, {"status": "disabled"})
        assert status == 403
        status, _, _ = admin_call("DELETE", f"/api/v1/admin/users/{admin_id}", admin)
        assert status == 403

    def a09():
        clear_rate_keys()
        device = call("POST", "/api/v1/auth/device/login", body={"email": EMAIL, "password": PASSWORD, "deviceName": "CRUD 探针", "platform": "android"})
        assert device[0] == 200
        token = device[2]["accessToken"]
        assert call("GET", "/api/v1/auth/me", token=token)[0] == 200
        status, _, _ = admin_call("PATCH", f"/api/v1/admin/users/{user['id']}", admin, {"password": NEW_PASSWORD})
        assert status == 200
        assert call("GET", "/api/v1/auth/me", token=token)[0] == 401
        assert call("GET", "/api/v1/auth/me", cookies=member)[0] == 401
        assert psql(f"SELECT count(*) FROM sessions WHERE user_id='{user['id']}'") == "0"
        assert psql(f"SELECT count(*) FROM device_sessions WHERE user_id='{user['id']}' AND revoked_at IS NULL") == "0"

    def a10():
        nonlocal member
        old = login(EMAIL, NEW_PASSWORD)
        status, _, _ = admin_call("PATCH", f"/api/v1/admin/users/{user['id']}", admin, {"email": NEW_EMAIL})
        assert status == 200
        assert call("GET", "/api/v1/auth/me", cookies=old)[0] == 401
        member = login(NEW_EMAIL, NEW_PASSWORD)
        detail = admin_call("GET", f"/api/v1/admin/users/{user['id']}", admin)[2]
        assert detail["email"] == NEW_EMAIL

    def a11():
        status, _, _ = admin_call("PATCH", f"/api/v1/admin/users/{user['id']}", admin, {"status": "disabled"})
        assert status == 200
        assert call("GET", "/api/v1/auth/me", cookies=member)[0] == 401
        assert admin_call("PATCH", f"/api/v1/admin/users/{user['id']}", admin, {"status": "active"})[0] == 200
        assert admin_call("PATCH", f"/api/v1/admin/users/{user['id']}", admin, {"status": "active"})[0] == 200

    def a12():
        status, _, payload = admin_call("DELETE", f"/api/v1/admin/users/{user['id']}", admin)
        assert status == 200 and payload["deleted"] is True
        assert admin_call("GET", f"/api/v1/admin/users/{user['id']}", admin)[0] == 404
        assert psql(f"SELECT count(*) FROM users WHERE id='{user['id']}'") == "0"

    def a13():
        blocked = create_user(admin, BLOCK_EMAIL, name="删除阻塞探针")
        status, _, payload = admin_call("POST", "/api/v1/spaces", admin, {"name": f"US {RUN}"})
        assert status == 201, (status, payload)
        SPACE_IDS.append(payload["id"])
        psql(f"UPDATE spaces SET owner_id='{blocked['id']}' WHERE id='{payload['id']}'")
        detail = admin_call("GET", f"/api/v1/admin/users/{blocked['id']}", admin)[2]
        assert detail["usage"]["canDelete"] is False
        assert any(item["key"] == "ownedSpaces" and item["count"] == 1 for item in detail["usage"]["blockers"])
        status, _, payload = admin_call("DELETE", f"/api/v1/admin/users/{blocked['id']}", admin)
        assert status == 409 and payload["error"]["code"] == "USER_HAS_REFERENCES"
        assert any(item["key"] == "ownedSpaces" for item in payload["error"]["details"]["blockers"])
        assert psql(f"SELECT count(*) FROM users WHERE id='{blocked['id']}'") == "1"
        space_id = SPACE_IDS[0]
        psql(f"DELETE FROM spaces WHERE id='{space_id}'")
        SPACE_IDS.remove(space_id)
        assert admin_call("DELETE", f"/api/v1/admin/users/{blocked['id']}", admin)[0] == 200

    tests = [
        ("A-01", "管理员创建与列表", a01),
        ("A-02", "重复邮箱返回 409", a02),
        ("A-03", "密码与角色字段校验", a03),
        ("A-04", "普通用户不可访问管理端点", a04),
        ("A-05", "详情不泄露哈希且带占用统计", a05),
        ("A-06", "修改姓名保持状态响应兼容", a06),
        ("A-07", "空 Patch/null/非法 UUID 校验", a07),
        ("A-08", "保护当前系统管理员", a08),
        ("A-09", "改密撤销 Web 与设备会话", a09),
        ("A-10", "改邮箱撤销会话", a10),
        ("A-11", "停用撤销会话且重复启用兼容", a11),
        ("A-12", "删除无业务引用用户", a12),
        ("A-13", "业务引用阻止删除且清理后可删", a13),
    ]
    try:
        for test in tests:
            check(*test)
    finally:
        cleanup()
    print(f"\nPASS={PASS} FAIL={FAIL}")
    return 1 if FAIL else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as error:
        print(f"FATAL  {type(error).__name__}: {error}")
        cleanup()
        sys.exit(2)
