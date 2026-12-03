# 箱货跟踪数据源接口固定补丁

补丁 `b4611f3-to-ec7efd3.patch` 共 34,097 字节，修改 10 个跟踪接口、工作台及测试相关文件。

| 身份 | SHA |
| --- | --- |
| 基线候选 | `b4611f3c8edbbb7bbeda3eb53ab3bf254ae0d06d` |
| 基线源码树 | `56d1a3beae229cdc032b4c6469c2262a391a33f7` |
| 交付候选 | `ec7efd3917bb19af4e8313477239d83be505b46d` |
| 交付源码树 | `d26a62169b668012cea879434bce08b08310d0bf` |
| 补丁 SHA-256 | `9fe1e42f411b170d5ba3f7de712a94c6aaf1ceb06b488bf556a835ce00b61ac3` |

## 在 Mac 的隔离副本重建

准备已经重建并核对过的 `b4611f3` 隔离副本。以实际 Git 索引树为基线，无需访问私有仓。将下列两个路径替换为实际位置。

```sh
set -e
worktree='/path/to/isolated-b4611f3'
patch='/path/to/b4611f3-to-ec7efd3.patch'
expected='9fe1e42f411b170d5ba3f7de712a94c6aaf1ceb06b488bf556a835ce00b61ac3'
test "$(shasum -a 256 "$patch" | cut -d ' ' -f 1)" = "$expected"
cd "$worktree"
git diff --quiet
test "$(git write-tree)" = '56d1a3beae229cdc032b4c6469c2262a391a33f7'
git apply --check --cached "$patch"
git apply --cached "$patch"
test "$(git write-tree)" = 'd26a62169b668012cea879434bce08b08310d0bf'
git restore --worktree -- .
git diff --quiet
```

源码树一致后可按原项目环境执行 `node --test prototype/agent/workbench-tracking.test.mjs`、`npm --prefix frontend/workbench test` 和 `python scripts/check_workbench_manifest.py`，并用合成来源核对默认未接入、两类适配器、H07、分页三态和换票清空。

上一轮 Windows 隔离结果为固定离线 175/175、HTTP 9/9、Edge 2/2、文件清单 21/21。本次交接覆盖补丁字节、固定基线和重建源码树。Mac 独立复核另行记录。`70a4c3d` 是另一条询价候选，合入时需先单独核对基线和冲突。
