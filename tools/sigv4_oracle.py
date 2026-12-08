#!/usr/bin/env python3
# SigV4 对拍用的独立实现：botocore 自己算一遍，与驱动的产出逐字节比。
# 输入（stdin JSON）：
#   header 模式（缺省）：{method,url,headers:{host,x-amz-content-sha256,x-amz-date,...},body_b64,access_key,secret_key,region}
#     输出 {authorization}；url 可带子资源 query（uploads/uploadId/partNumber），botocore 自动纳入 canonical query。
#   presign 模式：{mode:"presign",method,url,headers:{host,x-amz-date},expires,access_key,secret_key,region}
#     输出 {url}（botocore 生成的完整预签名 URL，含 X-Amz-Signature）；用 S3SigV4QueryAuth（UNSIGNED-PAYLOAD）。
# 时间戳通过 botocore.auth.get_current_datetime 注入，保证与驱动用的是同一秒。
import base64
import datetime
import json
import sys

import botocore.auth
from botocore.auth import S3SigV4QueryAuth, SigV4Auth
from botocore.awsrequest import AWSRequest
from botocore.credentials import Credentials

req = json.load(sys.stdin)
body = base64.b64decode(req.get("body_b64") or "")
stamp = req["headers"]["x-amz-date"]
fixed = datetime.datetime.strptime(stamp, "%Y%m%dT%H%M%SZ").replace(tzinfo=datetime.timezone.utc)
botocore.auth.get_current_datetime = lambda: fixed
creds = Credentials(access_key=req["access_key"], secret_key=req["secret_key"], token=None)

if req.get("mode") == "presign":
    # 预签名只签 host：X-Amz-Date 是 query 参数而非 header，不得进 SignedHeaders。
    request = AWSRequest(
        method=req["method"], url=req["url"], headers={"host": req["headers"]["host"]}, data=body,
    )
    S3SigV4QueryAuth(creds, "s3", req["region"], expires=int(req.get("expires", 900))).add_auth(request)
    print(json.dumps({"url": request.url}))
else:
    request = AWSRequest(method=req["method"], url=req["url"], headers=dict(req["headers"]), data=body)
    SigV4Auth(creds, "s3", req["region"]).add_auth(request)
    print(json.dumps({"authorization": request.headers.get("Authorization", "")}))