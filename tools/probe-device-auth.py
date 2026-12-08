#!/usr/bin/env python3
"""WSL 内运行：python3 tools/probe-device-auth.py [apiBase]"""
import concurrent.futures
import datetime as dt
import hashlib
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path

BASE = (sys.argv[1] if len(sys.argv) > 1 else os.environ.get("KH_BASE", "http://127.0.0.1:4000")).rstrip("/")
DISABLED_DOCS_BASE = os.environ.get("KH_DOCS_DISABLED_BASE", "").rstrip("/")
ROOT = Path(__file__).resolve().parents[1]
API_DIR = ROOT / "apps" / "api"
ADMIN_EMAIL = "admin@kh.local"
ADMIN_PASSWORD = "change_me_admin"
TEMP_PASSWORD = "ProbeDevice!2026"
NEW_PASSWORD = "ProbeDevice!2027"
USER_ID = str(uuid.uuid4())
EMAIL = f"probe-device-{USER_ID}@kh.local"
PASS = 0
FAIL = 0
CREATED_DEVICE_IDS = []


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


def response_headers(headers):
    result = dict(headers)
    cookies = headers.get_all("Set-Cookie", [])
    if cookies:
        result["Set-Cookie"] = cookies
    return result


def request(method, path, body=None, token=None, cookies=None, headers=None):
    hdrs = dict(headers or {})
    data = None
    if body is not None:
        if isinstance(body, bytes):
            data = body
        elif isinstance(body, str):
            data = body.encode()
        else:
            data = json.dumps(body).encode()
        if not any(key.lower() == "content-type" for key in hdrs):
            hdrs["Content-Type"] = "application/json"
    if token is not None:
        hdrs["Authorization"] = f"Bearer {token}"
    if cookies:
        hdrs["Cookie"] = "; ".join(f"{k}={v}" for k, v in cookies.items())
    req = urllib.request.Request(BASE + path, data=data, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(req, timeout=20) as response:
            raw = response.read()
            return response.status, response_headers(response.headers), raw
    except urllib.error.HTTPError as error:
        return error.code, response_headers(error.headers), error.read()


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
    for value in headers.get("Set-Cookie", []):
        pair = value.split(";", 1)[0].strip()
        if "=" in pair:
            key, val = pair.split("=", 1)
            cookies[key] = val
    assert "kh_session" in cookies and "kh_csrf" in cookies, cookies
    return cookies


def device_login(device_name, email=EMAIL, password=TEMP_PASSWORD):
    clear_rate_keys()
    status, _, payload = call("POST", "/api/v1/auth/device/login", body={
        "email": email, "password": password, "deviceName": device_name, "platform": "android",
    })
    assert status == 200, (status, payload)
    CREATED_DEVICE_IDS.append(payload["deviceId"])
    return payload


def bearer_me(token, cookies=None):
    return call("GET", "/api/v1/auth/me", token=token, cookies=cookies)


def set_temp_status(status, cookie, csrf):
    return call("PATCH", f"/api/v1/admin/users/{USER_ID}", cookies=cookie, headers={"X-CSRF-Token": csrf}, body={"status": status})


def check(test_id, name, fn):
    global PASS, FAIL
    try:
        detail = fn()
        print(f"PASS  R-{test_id}  {name}" + (f" | {detail}" if detail else ""))
        PASS += 1
    except Exception as error:
        print(f"FAIL  R-{test_id}  {name} | {type(error).__name__}: {error}")
        FAIL += 1


def setup():
    for _ in range(180):
        try:
            if call("GET", "/api/v1/health")[0] == 200:
                break
        except Exception:
            pass
        time.sleep(1)
    else:
        raise RuntimeError(f"API not ready: {BASE}")
    password_hash = subprocess.run(
        ["node", "-e", "require('argon2').hash(process.argv[1]).then(console.log)", TEMP_PASSWORD],
        cwd=API_DIR, check=True, text=True, capture_output=True,
    ).stdout.strip()
    psql(
        "INSERT INTO users (id,email,name,password_hash,is_system_admin,kind,status) VALUES "
        f"('{USER_ID}','{EMAIL}','设备认证探针','{password_hash}',false,'member','active')"
    )


def cleanup():
    clear_rate_keys()
    if CREATED_DEVICE_IDS:
        ids = ",".join(f"'{device_id}'" for device_id in CREATED_DEVICE_IDS)
        psql(f"DELETE FROM device_sessions WHERE id IN ({ids})")
    psql(f"DELETE FROM users WHERE id='{USER_ID}' AND email='{EMAIL}'")


def main():
    setup()
    clear_rate_keys()
    admin_cookie = login_cookie(ADMIN_EMAIL, ADMIN_PASSWORD)
    temp_cookie = login_cookie(EMAIL, TEMP_PASSWORD)
    admin_csrf = admin_cookie["kh_csrf"]
    temp_csrf = temp_cookie["kh_csrf"]
    main_device = device_login("主设备")
    second_device = device_login("待撤销设备")
    admin_device = device_login("管理员设备", ADMIN_EMAIL, ADMIN_PASSWORD)
    rotated_device = {}

    def r414():
        status, headers, payload = call("GET", "/api/v1/health")
        assert status == 200 and payload["status"] == "ok"
        assert re.fullmatch(r"[0-9a-f-]{36}", headers.get("X-Request-Id", ""))
        return "v1 health + requestId"

    def r415():
        status, _, payload = call("GET", "/health")
        assert status == 200 and payload["status"] == "ok"
        return "legacy health"

    def r416():
        status, headers, payload = call("GET", "/api/v1/no-such-route")
        assert status == 404 and set(payload) == {"error"}
        assert payload["error"]["requestId"] == headers.get("X-Request-Id")
        assert payload["error"]["code"] == "NOT_FOUND"

    def r417():
        status, _, _ = call("GET", "/auth/%2e%2e/me")
        assert status == 404, status

    def r418():
        status, _, _ = call("GET", "/api/api/v1/health")
        assert status == 404, status

    def r419():
        status, _, payload = call("GET", "/api/docs-json")
        assert status == 401 and payload["error"]["code"] == "UNAUTHORIZED"

    def r420():
        status, _, payload = call("GET", "/api/docs-json", cookies=admin_cookie)
        assert status == 200 and "/api/v1/auth/device/login" in payload["paths"]
        ui, _, html = call("GET", "/api/docs", cookies=admin_cookie)
        assert ui == 200 and "swagger" in html.lower()

    def r421():
        status, _, _ = call("GET", "/api/docs-json", cookies=temp_cookie)
        assert status == 401, status

    def r422():
        clear_rate_keys()
        status, _, payload = call("POST", "/api/v1/auth/device/login", cookies=temp_cookie, body={
            "email": EMAIL, "password": TEMP_PASSWORD, "platform": "android",
        })
        assert status == 403 and payload["error"]["code"] == "FORBIDDEN"

    def r423():
        clear_rate_keys()
        status, _, payload = call("POST", "/api/v1/auth/device/login", body="x=1", headers={
            "Content-Type": "application/x-www-form-urlencoded",
        })
        assert status == 415 and payload["error"]["code"] == "UNSUPPORTED_MEDIA_TYPE"

    def r424():
        payload = main_device
        assert re.fullmatch(r"[0-9a-f]{64}", payload["accessToken"])
        assert re.fullmatch(r"[0-9a-f]{64}", payload["refreshToken"])
        assert payload["tokenType"] == "Bearer" and payload["accessExpiresIn"] == 900
        assert "accessTokenHash" not in payload and "refreshTokenHash" not in payload
        return "opaque 64-hex / 900s"

    def r425():
        access_hash = hashlib.sha256(main_device["accessToken"].encode()).hexdigest()
        refresh_hash = hashlib.sha256(main_device["refreshToken"].encode()).hexdigest()
        row = psql(
            "SELECT access_token_hash,"
            "(SELECT token_hash FROM device_refresh_tokens WHERE session_id=d.id AND used_at IS NULL),"
            "EXTRACT(EPOCH FROM refresh_expires_at-access_expires_at)::bigint "
            f"FROM device_sessions d WHERE id='{main_device['deviceId']}'"
        ).split("|")
        assert row == [access_hash, refresh_hash, str(30 * 24 * 3600 - 900)], row
        raw_count = psql(
            "SELECT count(*) FROM device_sessions WHERE access_token_hash IN "
            f"('{main_device['accessToken']}','{main_device['refreshToken']}')"
        )
        assert raw_count == "0"

    def r426():
        status, _, payload = bearer_me(main_device["accessToken"])
        assert status == 200 and payload["user"]["id"] == USER_ID

    def r427():
        status, _, payload = bearer_me("0" * 64, temp_cookie)
        assert status == 401, (status, payload)

    def r428():
        status, _, payload = bearer_me(main_device["accessToken"], admin_cookie)
        assert status == 200 and payload["user"]["id"] == USER_ID

    def r429():
        status, _, _ = call("DELETE", f"/api/v1/auth/devices/{second_device['deviceId']}", token=main_device["accessToken"])
        assert status == 204
        assert bearer_me(second_device["accessToken"])[0] == 401
        return "Bearer 写操作免 CSRF"

    def r430():
        third = device_login("Cookie 撤销设备")
        path = f"/api/v1/auth/devices/{third['deviceId']}"
        denied, _, _ = call("DELETE", path, cookies=temp_cookie)
        allowed, _, _ = call("DELETE", path, cookies=temp_cookie, headers={"X-CSRF-Token": temp_csrf})
        assert denied == 403 and allowed == 204, (denied, allowed)
        assert bearer_me(third["accessToken"])[0] == 401

    def r431():
        status, _, payload = call("GET", "/api/v1/auth/devices", token=main_device["accessToken"])
        assert status == 200 and len(payload) == 1
        assert payload[0]["id"] == main_device["deviceId"] and payload[0]["current"] is True

    def r432():
        status, _, payload = call("POST", "/api/v1/auth/device/refresh", body={"refreshToken": main_device["refreshToken"]})
        assert status == 200 and payload["refreshToken"] != main_device["refreshToken"]
        assert payload["accessToken"] != main_device["accessToken"]
        assert bearer_me(main_device["accessToken"])[0] == 401
        assert bearer_me(payload["accessToken"])[0] == 200
        assert payload["refreshExpiresAt"] == main_device["refreshExpiresAt"]
        rotated_device.update(payload)
        return "access+refresh 轮换 / 非滑动"

    def r433():
        old_hash = hashlib.sha256(main_device["refreshToken"].encode()).hexdigest()
        used = psql(f"SELECT count(*) FROM device_refresh_tokens WHERE token_hash='{old_hash}' AND used_at IS NOT NULL")
        active = psql(f"SELECT count(*) FROM device_refresh_tokens WHERE session_id='{main_device['deviceId']}' AND used_at IS NULL")
        assert used == "1" and active == "1", (used, active)

    def r434():
        rotated = call("POST", "/api/v1/auth/device/refresh", body={"refreshToken": main_device["refreshToken"]})
        assert rotated[0] == 401 and rotated[2]["error"]["code"] == "REFRESH_INVALID"
        current = call("GET", "/api/v1/auth/devices", token=rotated_device["accessToken"])
        assert current[0] == 401
        revoked = psql(f"SELECT count(*) FROM device_sessions WHERE id='{main_device['deviceId']}' AND revoked_at IS NOT NULL")
        assert revoked == "1"

    def r435():
        device = device_login("并发刷新设备")
        body = json.dumps({"refreshToken": device["refreshToken"]}).encode()
        def refresh_once():
            req = urllib.request.Request(BASE + "/api/v1/auth/device/refresh", data=body, method="POST", headers={"Content-Type": "application/json"})
            try:
                with urllib.request.urlopen(req, timeout=20) as response:
                    return response.status
            except urllib.error.HTTPError as error:
                return error.code
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            statuses = sorted(pool.map(lambda _: refresh_once(), range(2)))
        assert statuses == [200, 401], statuses
        assert bearer_me(device["accessToken"])[0] == 401
        return f"statuses={statuses}"

    def r436():
        device = device_login("注销设备")
        path = "/api/v1/auth/device/logout"
        first = call("POST", path, body={"refreshToken": device["refreshToken"]})
        second = call("POST", path, body={"refreshToken": device["refreshToken"]})
        assert first[0] == 204 and second[0] == 204
        assert bearer_me(device["accessToken"])[0] == 401

    def r437():
        own = device_login("越权测试设备")
        status, _, _ = call("DELETE", f"/api/v1/auth/devices/{admin_device['deviceId']}", token=own["accessToken"])
        assert status == 404
        assert bearer_me(admin_device["accessToken"])[0] == 200

    def r438():
        first = device_login("全部注销一")
        second = device_login("全部注销二")
        status, _, _ = call("DELETE", "/api/v1/auth/devices", token=first["accessToken"])
        assert status == 204
        assert bearer_me(first["accessToken"])[0] == 401
        assert bearer_me(second["accessToken"])[0] == 401

    def r439():
        device = device_login("改密设备")
        status, _, _ = call("POST", "/api/v1/auth/password", cookies=temp_cookie, headers={"X-CSRF-Token": temp_csrf}, body={
            "currentPassword": TEMP_PASSWORD, "newPassword": NEW_PASSWORD,
        })
        assert status == 204
        assert bearer_me(device["accessToken"])[0] == 401
        assert call("GET", "/api/v1/auth/me", cookies=temp_cookie)[0] == 401
        sessions = psql(f"SELECT count(*) FROM sessions WHERE user_id='{USER_ID}'")
        assert sessions == "0"

    def r440():
        device = device_login("停用设备", password=NEW_PASSWORD)
        cookie = login_cookie(EMAIL, NEW_PASSWORD)
        status, _, _ = call("PATCH", f"/api/v1/admin/users/{USER_ID}", cookies=admin_cookie, headers={"X-CSRF-Token": admin_csrf}, body={"status": "disabled"})
        assert status == 200
        assert bearer_me(device["accessToken"])[0] == 401
        assert call("GET", "/api/v1/auth/me", cookies=cookie)[0] == 401
        assert psql(f"SELECT count(*) FROM sessions WHERE user_id='{USER_ID}'") == "0"

    def r441():
        clear_rate_keys()
        statuses = []
        for _ in range(6):
            status, headers, _ = call("POST", "/api/v1/auth/device/login", body={
                "email": ADMIN_EMAIL, "password": "wrong-password", "platform": "android",
            })
            statuses.append(status)
            if status == 429:
                assert int(headers.get("Retry-After", "0")) > 0
        assert statuses == [401, 401, 401, 401, 401, 429], statuses
        clear_rate_keys()
        return f"statuses={statuses}"

    def r442():
        assert set_temp_status("active", admin_cookie, admin_csrf)[0] == 200
        device = device_login("过期 access", password=NEW_PASSWORD)
        psql(f"UPDATE device_sessions SET access_expires_at=now()-interval '1 second' WHERE id='{device['deviceId']}'")
        assert bearer_me(device["accessToken"])[0] == 401

    def r443():
        assert set_temp_status("active", admin_cookie, admin_csrf)[0] == 200
        device = device_login("过期 refresh", password=NEW_PASSWORD)
        psql(f"UPDATE device_sessions SET access_expires_at=now()-interval '2 seconds',refresh_expires_at=now()-interval '1 second' WHERE id='{device['deviceId']}'")
        psql(f"UPDATE device_refresh_tokens SET expires_at=now()-interval '1 second' WHERE session_id='{device['deviceId']}'")
        status, _, payload = call("POST", "/api/v1/auth/device/refresh", body={"refreshToken": device["refreshToken"]})
        assert status == 401 and payload["error"]["code"] == "REFRESH_INVALID"
        assert bearer_me(device["accessToken"])[0] == 401

    def r444():
        v1 = call("GET", "/api/v1/auth/me")
        legacy = call("GET", "/auth/me")
        assert v1[0] == legacy[0] == 401
        assert set(v1[2]) == {"error"} and "code" not in v1[2]
        assert legacy[2]["code"] == "UNAUTHORIZED" and isinstance(legacy[2]["message"], str)
        assert legacy[2]["error"]["requestId"] == legacy[1].get("X-Request-Id")

    def r445():
        clear_rate_keys()
        statuses = []
        for attempt in range(1, 7):
            status, _, _ = call("POST", "/api/v1/auth/device/login", headers={
                "X-Forwarded-For": f"198.51.100.{attempt}",
            }, body={
                "email": ADMIN_EMAIL, "password": "wrong-password", "platform": "android",
            })
            statuses.append(status)
        clear_rate_keys()
        assert statuses == [401, 401, 401, 401, 401, 429], statuses
        return "未配置可信代理时 XFF 不可绕过限流"

    def r446():
        assert DISABLED_DOCS_BASE, "未设置 KH_DOCS_DISABLED_BASE"
        for path in ("/api/docs", "/api/docs-json", "/api/openapi.json"):
            try:
                urllib.request.urlopen(DISABLED_DOCS_BASE + path, timeout=10)
                raise AssertionError(f"{path} 应返回 404")
            except urllib.error.HTTPError as error:
                assert error.code == 404, (path, error.code)
        with urllib.request.urlopen(DISABLED_DOCS_BASE + "/api/v1/health", timeout=10) as response:
            assert response.status == 200
        return "生产模式文档端点全部 404，业务健康检查正常"

    tests = [
        (414, "v1 健康检查与请求 ID", r414),
        (415, "旧根路径健康检查兼容", r415),
        (416, "v1 错误 envelope 与请求 ID 一致", r416),
        (417, "旧路径编码穿越不重写", r417),
        (418, "禁止 /api 双重前缀", r418),
        (419, "OpenAPI 匿名访问拒绝", r419),
        (420, "系统管理员可读 UI 与 JSON", r420),
        (421, "普通用户不可读 OpenAPI", r421),
        (422, "设备登录拒绝 Web Cookie", r422),
        (423, "设备登录拒绝非 JSON", r423),
        (424, "访问/刷新令牌为不透明随机值", r424),
        (425, "数据库仅存 SHA-256 且 TTL 正确", r425),
        (426, "Bearer 访问现有 ACL 接口", r426),
        (427, "无效 Bearer 不回退 Cookie", r427),
        (428, "Bearer 优先于 Cookie", r428),
        (429, "Bearer 单设备撤销免 CSRF", r429),
        (430, "Cookie 写操作仍强制 CSRF", r430),
        (431, "设备列表仅本人且标记当前设备", r431),
        (432, "顺序刷新轮换且刷新期不滑动", r432),
        (433, "旧 refresh 已消费且仅一条活跃", r433),
        (434, "旧 refresh 重用撤销整个令牌族", r434),
        (435, "并发 refresh 仅一个成功", r435),
        (436, "设备注销即时失效且幂等", r436),
        (437, "不能撤销其他用户设备", r437),
        (438, "全部设备注销即时生效", r438),
        (439, "改密撤销设备与 Web 会话", r439),
        (440, "停用用户撤销设备与 Web 会话", r440),
        (441, "登录限流 5 次后返回 429", r441),
        (442, "过期 access token 拒绝", r442),
        (443, "过期 refresh token 拒绝并吊销", r443),
        (444, "旧路径错误保留顶层兼容字段", r444),
        (445, "未信任 XFF 时无法伪造 IP 绕过限流", r445),
    ]
    if DISABLED_DOCS_BASE:
        tests.append((446, "生产模式关闭 OpenAPI", r446))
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
