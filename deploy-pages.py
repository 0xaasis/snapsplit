#!/usr/bin/env python3
"""Deploy the hosted demo to Cloudflare Pages (advanced mode _worker.js).

Run ./build-worker.sh first. The credential comes from the registered
custom.cloudflare connection; the raw token never appears here. Only
touches the snapsplit Pages project.

First deploy only:
  python3 deploy-pages.py --init-config
That sets nodejs_compat and generates SNAP_TOKEN_SECRET inside this
script, sends it to Cloudflare as a secret, and never prints or saves
it. Later deploys run without the flag so open deal links keep
working. Re-running --init-config rotates the secret and kills every
open deal link.
"""
import base64, hashlib, json, os, secrets, sys, urllib.parse, urllib.request, uuid
sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request, read_json_response

BASE = "https://api.cloudflare.com/client/v4"
PROJECT = "snapsplit"
ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "dist-pages")

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused")

def _open(req, timeout=180):
    try:
        with urllib.request.build_opener(NoRedirect()).open(req, timeout=timeout) as r:
            return r.status, read_json_response(r)
    except urllib.error.HTTPError as e:
        return e.code, read_json_response(e)

def call(method, path, body=None, ctype=None):
    req = urllib.request.Request(BASE + path, method=method, data=body)
    if ctype:
        req.add_header("Content-Type", ctype)
    add_surrogate_to_request(req, "custom.cloudflare", allowed_hosts=["api.cloudflare.com"])
    return _open(req)

def call_jwt(method, path, jwt, body=None, ctype=None):
    req = urllib.request.Request(BASE + path, method=method, data=body)
    if ctype:
        req.add_header("Content-Type", ctype)
    req.add_header("Authorization", "Bearer " + jwt)
    return _open(req)

def account_id():
    # Read only, to find the account that holds the Pages projects.
    status, body = call("GET", "/zones?name=" + urllib.parse.quote("digg.fun"))
    if status != 200 or not body.get("result"):
        raise SystemExit(f"account lookup failed HTTP {status}")
    return body["result"][0]["account"]["id"]

def multipart(fields):
    boundary = "----cfpy" + uuid.uuid4().hex
    parts = []
    for name, value, filename, ctype in fields:
        disp = f'Content-Disposition: form-data; name="{name}"'
        if filename:
            disp += f'; filename="{filename}"'
        head = f"--{boundary}\r\n{disp}\r\nContent-Type: {ctype}\r\n\r\n"
        raw = value.encode() if isinstance(value, str) else value
        parts.append(head.encode() + raw + b"\r\n")
    parts.append(f"--{boundary}--\r\n".encode())
    return b"".join(parts), f"multipart/form-data; boundary={boundary}"

def asset_hash(data, filename):
    ext = os.path.splitext(filename)[1].lstrip(".")
    b64 = base64.b64encode(data).decode()
    return hashlib.sha256((b64 + ext).encode()).hexdigest()[:32], b64

def ensure_project(acct):
    status, body = call("GET", f"/accounts/{acct}/pages/projects/{PROJECT}")
    if status == 200 and body.get("result"):
        p = body["result"]
        print(json.dumps({"exists": True, "name": p.get("name"),
                          "subdomain": p.get("subdomain")}))
        return p
    payload = json.dumps({"name": PROJECT, "production_branch": "main"}).encode()
    status, body = call("POST", f"/accounts/{acct}/pages/projects", payload, "application/json")
    if status not in (200, 201) or not body.get("result"):
        raise SystemExit(f"project create failed HTTP {status} {json.dumps(body)[:400]}")
    p = body["result"]
    print(json.dumps({"created": True, "name": p.get("name"),
                      "subdomain": p.get("subdomain")}))
    return p

def init_config(acct):
    cfg = {
        "env_vars": {
            "SNAP_TOKEN_SECRET": {
                "type": "secret_text",
                "value": secrets.token_urlsafe(48),
            },
        },
        "compatibility_date": "2026-12-01",
        "compatibility_flags": ["nodejs_compat"],
    }
    payload = json.dumps({"deployment_configs": {"production": cfg, "preview": cfg}}).encode()
    status, body = call("PATCH", f"/accounts/{acct}/pages/projects/{PROJECT}",
                        payload, "application/json")
    print(json.dumps({"config_patch_http": status, "success": body.get("success"),
                      "errors": body.get("errors")}))
    if status != 200:
        raise SystemExit("config patch failed")

def deploy(acct):
    worker_path = os.path.join(ROOT, "_worker.js")
    if not os.path.isfile(worker_path):
        raise SystemExit("dist-pages/_worker.js missing, run ./build-worker.sh first")
    # The video and og.png are hosted binaries, not in the public repo.
    # A fresh clone builds without them, and deploying that bundle
    # would replace the live demo with one missing both files.
    missing = [fn for fn in ("snapsplit-demo-90s.mp4", "og.png")
               if not os.path.isfile(os.path.join(ROOT, fn))]
    if missing and "--allow-missing-assets" not in sys.argv:
        raise SystemExit(
            "refusing to deploy, dist-pages is missing " + ", ".join(missing) +
            " (hosted binaries, not in the public repo). "
            "Pass --allow-missing-assets only if that is really intended.")
    worker_code = open(worker_path, "rb").read()
    files, modules = [], []
    for fn in sorted(os.listdir(ROOT)):
        ap = os.path.join(ROOT, fn)
        if not os.path.isfile(ap) or fn == "_worker.js":
            continue
        # The hashed page module wrangler emits ships inside the worker
        # bundle. Everything else is a plain static asset.
        if fn.endswith("-index.html"):
            modules.append((fn, ap))
        else:
            files.append(("/" + fn, ap))
    assets, manifest = {}, {}
    for rel, ap in files:
        data = open(ap, "rb").read()
        h, b64 = asset_hash(data, os.path.basename(ap))
        manifest[rel] = h
        ctype = ("application/javascript" if rel.endswith(".js")
                 else "video/mp4" if rel.endswith(".mp4")
                 else "image/png" if rel.endswith(".png") else "text/html")
        assets.setdefault(h, {"value": b64, "contentType": ctype, "size": len(data)})
    status, body = call("GET", f"/accounts/{acct}/pages/projects/{PROJECT}/upload-token")
    jwt = (body.get("result") or {}).get("jwt")
    if status != 200 or not jwt:
        raise SystemExit(f"upload-token failed HTTP {status} {json.dumps(body)[:300]}")
    hashes = list(assets)
    status, body = call_jwt("POST", "/pages/assets/check-missing", jwt,
                            json.dumps({"hashes": hashes}).encode(), "application/json")
    if status != 200:
        raise SystemExit(f"check-missing failed HTTP {status} {json.dumps(body)[:300]}")
    result = body.get("result")
    missing = result if isinstance(result, list) else hashes
    if missing:
        payload = [{"key": h, "value": assets[h]["value"],
                    "metadata": {"contentType": assets[h]["contentType"]},
                    "base64": True} for h in missing]
        status, body = call_jwt("POST", "/pages/assets/upload", jwt,
                                json.dumps(payload).encode(), "application/json")
        if status != 200:
            raise SystemExit(f"asset upload failed HTTP {status} {json.dumps(body)[:300]}")
    call_jwt("POST", "/pages/assets/upsert-hashes", jwt,
             json.dumps({"hashes": hashes}).encode(), "application/json")
    inner_fields = [
        ("metadata", json.dumps({"main_module": "_worker.js"}), None, "application/json"),
        ("_worker.js", worker_code, "_worker.js", "application/javascript+module"),
    ]
    for fn, ap in modules:
        inner_fields.append((fn, open(ap, "rb").read(), fn, "text/plain"))
    inner, inner_ctype = multipart(inner_fields)
    routes = json.dumps({"version": 1, "include": ["/*"],
                         "exclude": ["/snapsplit-demo-90s.mp4", "/og.png", "/qr.js",
                                  "/passkey-kit.js"]})
    fields = [("manifest", json.dumps(manifest), None, "application/json"),
              ("branch", "main", None, "text/plain"),
              ("_worker.bundle", inner, "_worker.bundle", inner_ctype),
              ("_routes.json", routes, "_routes.json", "application/json")]
    data, ctype = multipart(fields)
    status, body = call("POST", f"/accounts/{acct}/pages/projects/{PROJECT}/deployments",
                        data, ctype)
    if status not in (200, 201):
        raise SystemExit(f"deployment failed HTTP {status} {json.dumps(body)[:500]}")
    dep = body.get("result") or {}
    print(json.dumps({"deployment_id": dep.get("id"), "url": dep.get("url"),
                      "environment": dep.get("environment"),
                      "files": sorted(manifest),
                      "modules": [fn for fn, _ in modules]}, indent=1))

if __name__ == "__main__":
    acct = account_id()
    ensure_project(acct)
    if "--init-config" in sys.argv:
        init_config(acct)
    deploy(acct)
