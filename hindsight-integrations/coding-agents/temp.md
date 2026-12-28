# Hindsight 升级后需要执行（官方合并前临时保留）

**更新 coding-agents：**

```
npx @vectorize-io/hindsight-coding-agents stats
npx @vectorize-io/hindsight-coding-agents update
```

**更新后重新安装 for agy、omp：**

```powershell
cd D:\Project\GitHub\hindsight\hindsight-integrations\coding-agents
npm ci
npm run build

$dst = "$env:USERPROFILE\.hindsight\coding-agents\dist"

# 只修 Antigravity
Copy-Item dist\antigravity-hook.js $dst\ -Force
```

```bash
cd /d/Project/GitHub/hindsight/hindsight-integrations/coding-agents
npm run build
node dist/installer.js install omp
```

**新增了 omp 客户端，需要更新 hindsight-control-plane 服务：**

```bash
cd /d/Project/GitHub/hindsight

ICON_B64=$(base64 -w0 hindsight-control-plane/public/img/harness/omp.svg)
ssh ubuntu "python3 - '$ICON_B64'" <<'PY'
import base64
import re
import sys
from pathlib import Path

base = Path("/home/ubuntu/.npm-global/lib/node_modules/@vectorize-io/hindsight-control-plane")
icon = base64.b64decode(sys.argv[1])

omo_re = re.compile(
    r'(?:"?omo"?\s*:\s*\{\s*id\s*:\s*"omo"\s*,\s*label\s*:\s*"oh-my-openagent"\s*,'
    r'\s*src\s*:\s*"/img/harness/omo\.svg"\s*\})'
)
omp_re = re.compile(r'(?:"?omp"?\s*:\s*\{\s*id\s*:\s*"omp"\s*,)')
entry = ',omp:{id:"omp",label:"oh-my-pi",src:"/img/harness/omp.svg"}'

patched = 0
already = 0

for path in (base / "standalone" / ".next").rglob("*.js"):
    try:
        text = path.read_text(encoding="utf-8", errors="surrogateescape")
    except OSError:
        continue

    if omp_re.search(text):
        already += 1
        continue

    match = omo_re.search(text)
    if not match:
        continue

    path.write_text(
        text[: match.end()] + entry + text[match.end() :],
        encoding="utf-8",
        errors="surrogateescape",
    )
    patched += 1
    print(f"patched {path.relative_to(base)}")

if patched == 0 and already == 0:
    raise SystemExit("ERROR: omo harness-logo registry entry not found; Control Plane layout changed")

for rel in ("public/img/harness/omp.svg", "standalone/public/img/harness/omp.svg"):
    target = base / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(icon)

print(f"done: patched={patched}, already-patched={already}")
PY

ssh ubuntu 'sudo -n systemctl restart hindsight-control-plane'
```
