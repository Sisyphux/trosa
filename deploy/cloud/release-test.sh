#!/usr/bin/env bash
# 发布前的唯一验证实现：对“即将发布的这棵树”跑完整本地门禁。
#
# 为什么必须只有一份实现：
#   任务区（agent worktree）、release candidate（干净 release worktree）和最终
#   发布的 commit 如果各自有一份测试逻辑，就会出现“在开发机上绿、在发布候选上
#   红”的漂移。2026-09-16 已经真发生一次：tests/test_release_mechanism.py 的
#   三个用例隐式依赖未纳入版本控制的 deploy/cloud/workbench.env，于是它们只在
#   “恰好有本机密钥的那个工作区”里绿过；任何干净检出（新 clone、任务区、
#   release worktree）都红。本脚本保证验证对象永远是当前这棵树，而不是别的树。
#
# 调用方：
#   deploy/cloud/release-commit.sh   干净 release worktree，push 之前
#   deploy/cloud/agent-worktree.sh   test --task（任务区）
#   deploy/cloud/auto-publish.sh     遗留文件清单入口
#
# 用法：
#   release-test.sh [--quick | --fast] [--dir DIR]
#     --quick  只做语法检查（不跑 Python 回归与扩展测试）
#     --fast   开发期快档：语法检查 + 单元测试子集（由 agent-worktree.sh test 使用；
#              发布前门禁从不使用它，publish/流水线永远跑完整档）
#     --dir    指定要验证的代码树（默认：本脚本所在的树）
#
# 环境变量：
#   TROSA_RELEASE_TEST_SHARDS   Python 回归的并行分片数（默认 4，上限为 CPU 数；
#                               设为 1 即单进程串行）。用例集合不因此减少。
set -euo pipefail
export LC_ALL=C

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TREE="$(cd "$SCRIPT_DIR/../.." && pwd)"
# 共享库提供并行门禁运行器；门禁实现本身仍只有这一份 release-test.sh。
# shellcheck source=lib-release-gate.sh
source "$SCRIPT_DIR/lib-release-gate.sh"
# 并行分支进程：库运行器运行期间填充，trap 据此回收。
RELEASE_GATE_PARALLEL_PIDS=()
QUICK=0
FAST=0
SHARD_COUNT=1
TEST_DATA_DIR=""
TEST_ENV_FILE=""
LOG_DIR=""

usage() {
  cat <<'EOF'
Usage:
  release-test.sh [--quick | --fast] [--dir DIR]

--quick 只做 Python/JavaScript 语法检查，用于快速反馈；
--fast  开发期快档：快速检查 + 单元测试子集（跳过 PostgreSQL/Chromium/扩展），
       只由 agent-worktree.sh test 在改动范围安全时使用；发布前门禁不读此档；
默认执行完整门禁：快速检查 → 并行（[隔离数据目录 Python 回归（失败重跑一次）] ∥
[真实 PostgreSQL 演练 → 真实 Chromium 页面验收 → Inbox 专项验收（浏览器步骤仅对基础
设施故障重跑一次并记入 flake 台账；断言失败绝不重跑）] ∥ [浏览器扩展回归]）。任一
分支失败整道门禁失败。退出码非 0 表示这棵树不可发布。
EOF
}

fail() {
  printf 'release-test: %s\n' "$*" >&2
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --quick) QUICK=1; shift ;;
    --fast) FAST=1; shift ;;
    --dir)
      [[ $# -ge 2 ]] || fail '--dir 需要一个路径'
      [[ -d "$2" ]] || fail "--dir 不是目录：$2"
      TREE="$(cd "$2" && pwd)"
      shift 2
      ;;
    --help|-h) usage; exit 0 ;;
    *) fail "未知参数：$1（--help 查看用法）" ;;
  esac
done

cleanup() {
  local status=$?
  trap - EXIT
  # 并行门禁：先回收仍在运行的子分支，再清理共享临时资源。此处子 shell 已清除
  # 自身 EXIT trap，保证清理只在父进程发生一次。
  local pid
  if [[ ${#RELEASE_GATE_PARALLEL_PIDS[@]} -gt 0 ]]; then
    for pid in "${RELEASE_GATE_PARALLEL_PIDS[@]}"; do kill "$pid" 2>/dev/null || true; done
    for pid in "${RELEASE_GATE_PARALLEL_PIDS[@]}"; do wait "$pid" 2>/dev/null || true; done
  fi
  if [[ -n "$TEST_DATA_DIR" && -d "$TEST_DATA_DIR" ]]; then
    rm -rf -- "$TEST_DATA_DIR"
  fi
  if [[ -n "$TEST_ENV_FILE" && -f "$TEST_ENV_FILE" ]]; then
    rm -f "$TEST_ENV_FILE"
  fi
  if [[ -n "$LOG_DIR" && -d "$LOG_DIR" ]]; then
    rm -rf -- "$LOG_DIR"
  fi
  # 门禁拥有 PostgreSQL rehearsal 服务的生命周期：无论是完整跑完还是中途失败，
  # 都在这里统一停止一次（幂等）。浏览器验收在复用模式下不再停它。
  if [[ -n "$TREE" && -x "${PYTHON_BIN:-}" ]]; then
    "$PYTHON_BIN" "$TREE/tools/postgres_rehearsal.py" stop >/dev/null 2>&1 || true
  fi
  exit "$status"
}
trap cleanup EXIT

PYTHON_BIN="$TREE/.venv/bin/python"
[[ -x "$PYTHON_BIN" ]] || fail "找不到项目 Python：$PYTHON_BIN（先创建 .venv；隔离区可用 symlink 复用主仓 .venv）"
command -v node >/dev/null 2>&1 || fail '找不到 node，无法执行前端语法检查'

cd "$TREE"
printf '\n==> 验证对象 tree=%s\n' "$TREE"
if commit="$(git -C "$TREE" rev-parse HEAD 2>/dev/null)"; then
  printf '     commit=%s\n' "$commit"
  if [[ -n "$(git -C "$TREE" status --porcelain --untracked-files=no 2>/dev/null)" ]]; then
    printf '     注意：该树存在未提交的已跟踪改动；验证结果对应的是工作区内容，不是 commit\n' >&2
  fi
else
  printf '     注意：该目录不是 Git 工作树；验证结果无法锚定到任何 commit\n' >&2
fi

printf '\n==> Python 语法检查\n'
"$PYTHON_BIN" -m py_compile app.py db.py scheduler.py serve.py serve_rehearsal.py
printf '完成：Python 语法检查\n'

printf '\n==> 迁移目录完整性（编号唯一、可被运行时应用）\n'
"$PYTHON_BIN" "$TREE/tools/check_migrations.py" --dir "$TREE"
printf '完成：迁移目录完整性\n'

printf '\n==> 前端 JavaScript 语法检查\n'
node --check app/static/app.js
printf '完成：前端 JavaScript 语法检查\n'

if [[ "$QUICK" == 1 ]]; then
  printf '\nrelease-test: OK tree=%s quick=1\n' "$TREE"
  exit 0
fi

if [[ "$FAST" != 1 ]]; then
  command -v npm >/dev/null 2>&1 || fail '找不到 npm，无法执行浏览器扩展回归'
  [[ -d "$TREE/browser-extension/node_modules" ]] \
    || fail "找不到 $TREE/browser-extension/node_modules（先在 browser-extension 执行 npm install；隔离区可用 symlink 复用主仓）"
fi

# Some source-level release tests invoke trosa-release for argument/routing
# checks. They must not depend on a developer's real workbench.env (which is
# intentionally absent from clean clones and release worktrees), and they must
# never inherit credentials or production routing during a local regression.
TEST_ENV_FILE="$(mktemp "${TMPDIR:-/tmp}/trosa-release-test-env.XXXXXX")"
{
  printf 'TRADE_OS_SSH_HOST=test-host.invalid\n'
} >"$TEST_ENV_FILE"

# 并行分支通过共享日志目录汇总输出；父进程在 trap 中统一回收。
LOG_DIR="$(mktemp -d "${TMPDIR:-/tmp}/trosa-release-gate.XXXXXX")"
# 一整条门禁只选一个 rehearsal 端口，Python 集成测试与浏览器验收共用同一个
# loopback 服务，避免第二次调用时因端口不同而停-起一次 PostgreSQL。
REHEARSAL_GATE_PORT="${TROSA_RELEASE_REHEARSAL_PORT:-}"
if [[ -z "$REHEARSAL_GATE_PORT" ]]; then
  REHEARSAL_GATE_PORT="$("$PYTHON_BIN" -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()')"
fi
export TROSA_REHEARSAL_PORT="$REHEARSAL_GATE_PORT"

# 隔离数据目录由父进程创建并回收：并行子 shell 里的赋值不会传回父进程。
TEST_DATA_DIR="$(mktemp -d "${TMPDIR:-/tmp}/trosa-release-test.XXXXXX")"

# 单个回归分片：只跑分配到的测试类，使用自己的隔离数据目录。
# Never inherit a developer's formal PostgreSQL settings or rehearsal DSN.
# The default gate is an isolated SQLite regression; PostgreSQL acceptance is
# an explicit, separate rehearsal command.
#
# Also drop the caller's agent role (TRADE_OS_AGENT_ROLE). The gate is the
# neutral verification environment: when a dev/review session runs it, the
# source-level release tests must not inherit that role and have the release
# boundaries reject their own stubbed publish calls. The role guard itself is
# still covered explicitly by tests/test_release_boundaries.py, which sets the
# role per subprocess instead of relying on ambient state.
run_python_regression_shard() {
  local shard=$1
  shift
  local data="$TEST_DATA_DIR/shard-$shard"
  rm -rf -- "$data"
  mkdir -p -- "$data"
  env \
    -u TRADE_OS_AGENT_ROLE \
    -u TRADE_OS_DATABASE_URL \
    -u PGPASSFILE \
    -u TROSA_REHEARSAL \
    -u TROSA_REHEARSAL_DATABASE_URL \
    CRM_ENV=development \
    TRADE_OS_DEV_SQLITE=1 \
    TRADE_OS_DATA_BACKEND=sqlite \
    TRADE_OS_WORKBENCH_ENV="$TEST_ENV_FILE" \
    CRM_DB_PATH="$data" \
    "$PYTHON_BIN" -m unittest "$@" -v
}

# 分片计划里属于某个分片的测试类（每行一个 tests.<module>.<Class>）。
python_regression_ids() {
  local want=$1 idx test_id
  while IFS=$'\t' read -r idx test_id; do
    [[ "$idx" == "$want" ]] || continue
    printf '%s\n' "$test_id"
  done <"$LOG_DIR/python-shard-plan.tsv"
}

# 枚举测试类并按用例数做最长优先（LPT）分片，写出 "<分片>\t<测试类>" 计划。
# 标准输出最后一行是哨兵 "PLAN\t<实际分片数>\t<发现的用例数>"，供调用方校验；
# 测试模块导入时可能先打印别的内容，调用方只认这一行。
#
# 按类而不是按文件分片：单个测试文件可能就有上百个用例（test_risk_regressions
# 约 50 秒），按文件分会让一个分片成为长杆。类整体保留，类内方法顺序不变。
# 发现的用例数包含因缺少 PostgreSQL 演练环境而整类跳过的用例，因此分片实际
# 执行数会小于它；计划覆盖发现的每个类，导入失败的模块直接 fail closed。
build_python_shard_plan() {
  local plan=$1 shards=$2 plan_data="$TEST_DATA_DIR/plan"
  # 用与分片完全相同的环境做发现：否则某个模块可能在这里被导入、到分片里却因
  # 继承了不同的环境变量而少定义测试，计划与执行就会不一致。
  rm -rf -- "$plan_data"
  mkdir -p -- "$plan_data"
  env \
    -u TRADE_OS_AGENT_ROLE \
    -u TRADE_OS_DATABASE_URL \
    -u PGPASSFILE \
    -u TROSA_REHEARSAL \
    -u TROSA_REHEARSAL_DATABASE_URL \
    CRM_ENV=development \
    TRADE_OS_DEV_SQLITE=1 \
    TRADE_OS_DATA_BACKEND=sqlite \
    TRADE_OS_WORKBENCH_ENV="$TEST_ENV_FILE" \
    CRM_DB_PATH="$plan_data" \
    "$PYTHON_BIN" - "$TREE" "$plan" "$shards" <<'PY'
import sys
import unittest
from pathlib import Path

tree, plan_path, requested = sys.argv[1], sys.argv[2], int(sys.argv[3])
loader = unittest.TestLoader()
suite = loader.discover(str(Path(tree) / "tests"), pattern="test_*.py",
                        top_level_dir=tree)


def walk(node):
    for child in node:
        if isinstance(child, unittest.TestSuite):
            yield from walk(child)
        else:
            yield child


tests = list(walk(suite))
failed = sorted({test.id() for test in tests
                 if type(test).__name__ == "_FailedTest"})
if failed:
    print("release-test: 测试发现失败：" + ", ".join(failed), file=sys.stderr)
    raise SystemExit(1)
groups = {}
for test in tests:
    class_id = test.id().rsplit(".", 1)[0]
    groups[class_id] = groups.get(class_id, 0) + 1
if not groups:
    print("release-test: 没有发现任何测试类", file=sys.stderr)
    raise SystemExit(1)
shards = min(requested, len(groups))
bins = [0] * shards
rows = []
for class_id, count in sorted(groups.items(),
                              key=lambda item: (-item[1], item[0])):
    target = min(range(shards), key=lambda index: (bins[index], index))
    bins[target] += count
    rows.append((target, class_id))
with open(plan_path, "w", encoding="utf-8") as handle:
    for target, class_id in sorted(rows):
        handle.write(f"{target}\t{class_id}\n")
print(f"PLAN\t{shards}\t{len(tests)}")
PY
}

# Python 回归：按测试类做 LPT 分片并行执行（默认 4 路，可用
# TROSA_RELEASE_TEST_SHARDS 覆盖；1 即单进程串行）。
#
# 用例集合、环境变量与隔离方式都与串行门禁一致，区别只是把同一批测试分散到
# 多个进程。计划覆盖发现的每个测试类；任何分片失败都单独重跑一次，仍失败则
# 整道门禁失败。分片没有结果按失败处理，不允许“分片静默为空”却显示通过。
run_python_regression() {
  local ids=() id shard idx pids=() logs=() failed=()
  local plan_output plan_info discovered total=0 ran tests secs
  SHARD_COUNT="$(release_gate_default_shards 0)" || {
    printf 'release-test: 无法确定回归分片数\n' >&2
    return 1
  }
  plan_output="$(build_python_shard_plan "$LOG_DIR/python-shard-plan.tsv" \
    "$SHARD_COUNT")" || {
    printf 'release-test: 无法生成回归分片计划\n' >&2
    return 1
  }
  # 测试模块导入时可能向 stdout 打印内容；只认 PLAN 哨兵行，避免误读。
  plan_info="$(printf '%s\n' "$plan_output" \
    | grep -E '^PLAN[[:space:]]' | tail -1 | cut -f2,3 || true)"
  SHARD_COUNT="$(printf '%s' "$plan_info" | cut -f1)"
  discovered="$(printf '%s' "$plan_info" | cut -f2)"
  if [[ ! "$SHARD_COUNT" =~ ^[1-9][0-9]*$ || ! "$discovered" =~ ^[1-9][0-9]*$ ]]; then
    printf 'release-test: 分片计划输出无效：%s\n' "$plan_info" >&2
    return 1
  fi
  printf '分片计划：发现 %s 个用例 → %s 路并行\n' "$discovered" "$SHARD_COUNT"

  for ((shard = 0; shard < SHARD_COUNT; shard++)); do
    logs+=("$LOG_DIR/python-shard-$shard.log")
    ids=()
    while IFS= read -r id; do
      ids+=("$id")
    done < <(python_regression_ids "$shard")
    if [[ ${#ids[@]} -eq 0 ]]; then
      printf 'release-test: 分片 %s 没有分配到测试类，拒绝继续\n' "$shard" >&2
      return 1
    fi
    ( run_python_regression_shard "$shard" "${ids[@]}" ) \
      >"${logs[$shard]}" 2>&1 &
    pids+=($!)
  done

  for ((shard = 0; shard < SHARD_COUNT; shard++)); do
    if ! wait "${pids[$shard]}"; then
      failed+=("$shard")
    fi
  done

  # 只重跑失败的分片：串行门禁原本整条重跑一次，这里保持同样的“一次重跑”容忍度，
  # 但不必让已通过的分片陪跑。
  if [[ ${#failed[@]} -gt 0 ]]; then
    printf '失败：分片 %s 未通过，单独重跑一次\n' "${failed[*]}" >&2
    sleep 1
    local final_failed=()
    for shard in "${failed[@]}"; do
      ids=()
      while IFS= read -r id; do
        ids+=("$id")
      done < <(python_regression_ids "$shard")
      # 第一次的输出挪到 .run1，重跑不覆盖它：两次失败原因可能不同。
      mv -f -- "${logs[$shard]}" "${logs[$shard]}.run1" 2>/dev/null || true
      if ( run_python_regression_shard "$shard" "${ids[@]}" ) \
          >"${logs[$shard]}" 2>&1; then
        printf '分片 %s 第 2 次运行通过\n' "$shard" >&2
      else
        final_failed+=("$shard")
      fi
    done
    if [[ ${#final_failed[@]} -gt 0 ]]; then
      printf 'release-test: Python 回归分片 %s 两次均失败\n' \
        "${final_failed[*]}" >&2
      # 日志目录在退出时删除，失败原因必须先打出来，否则证据里只剩“分片失败”。
      for shard in "${final_failed[@]}"; do
        printf '\n----- Python 回归分片 %s/%s 输出（第 1 次）-----\n' \
          "$((shard + 1))" "$SHARD_COUNT" >&2
        cat "${logs[$shard]}.run1" >&2 || true
        printf '\n----- Python 回归分片 %s/%s 输出（第 2 次）-----\n' \
          "$((shard + 1))" "$SHARD_COUNT" >&2
        cat "${logs[$shard]}" >&2 || true
      done
      return 1
    fi
  fi

  for ((shard = 0; shard < SHARD_COUNT; shard++)); do
    printf '\n----- Python 回归分片 %s/%s 输出 -----\n' \
      "$((shard + 1))" "$SHARD_COUNT"
    cat "${logs[$shard]}"
  done

  for ((shard = 0; shard < SHARD_COUNT; shard++)); do
    ran="$(grep -Eo 'Ran [0-9]+ tests? in [0-9.]+s' "${logs[$shard]}" \
      | tail -1 || true)"
    tests="$(printf '%s' "$ran" | awk '{print $2}')"
    secs="$(printf '%s' "$ran" | awk '{print $5}' | tr -d s)"
    if [[ -z "$tests" ]]; then
      printf 'release-test: 分片 %s 没有测试结果，拒绝把空结果当通过\n' "$shard" >&2
      return 1
    fi
    printf '分片 %s：%s 个用例，%s 秒\n' "$shard" "$tests" "${secs:-?}"
    total=$((total + tests))
  done
  if ((total <= 0)); then
    printf 'release-test: Python 回归没有执行任何用例，拒绝继续\n' >&2
    return 1
  fi
  if ((total > discovered)); then
    printf 'release-test: 分片合计 %s 个用例，超过发现的 %s，拒绝继续\n' \
      "$total" "$discovered" >&2
    return 1
  fi
  if ((total < discovered)); then
    printf '说明：%s 个用例因环境跳过（如 PostgreSQL 专项），与串行门禁一致\n' \
      "$((discovered - total))"
  fi
  printf '完成：Python 回归 %s 个用例（%s 路并行）\n' "$total" "$SHARD_COUNT"
}

# 开发期快档的单元测试子集：每个文件都已确认在数秒内完成、且不依赖 PostgreSQL/
# Chromium/扩展。它只给 agent-worktree.sh test 的文档/CLI/测试改动用；发布前完整
# 门禁（release-commit.sh）从不传 --fast，因此发布判定完全不变。
FAST_TEST_FILES=(
  test_release_tier.py
  test_release_boundaries.py
  test_release_commit_entrypoint.py
  test_migration_integrity.py
  test_runtime_contract.py
)

run_fast_python_regression() {
  rm -rf -- "$TEST_DATA_DIR"
  mkdir -p -- "$TEST_DATA_DIR"
  local pattern
  for pattern in "${FAST_TEST_FILES[@]}"; do
    printf '\n  -- %s\n' "$pattern"
    env \
      -u TRADE_OS_AGENT_ROLE \
      -u TRADE_OS_DATABASE_URL \
      -u PGPASSFILE \
      -u TROSA_REHEARSAL \
      -u TROSA_REHEARSAL_DATABASE_URL \
      CRM_ENV=development \
      TRADE_OS_DEV_SQLITE=1 \
      TRADE_OS_DATA_BACKEND=sqlite \
      TRADE_OS_WORKBENCH_ENV="$TEST_ENV_FILE" \
      CRM_DB_PATH="$TEST_DATA_DIR" \
      "$PYTHON_BIN" -m unittest discover -s tests -p "$pattern" -v || return 1
  done
  return 0
}

# 开发期快档在快速语法/迁移检查之后执行：只跑上面的秒级子集，跳过 PostgreSQL、
# Chromium 与浏览器扩展。它不写完整证据，也不登记可复用验收树。
if [[ "$FAST" == 1 ]]; then
  printf '\n==> 开发快档：单元测试子集（隔离数据目录；跳过 PostgreSQL/Chromium/扩展）\n'
  if run_fast_python_regression; then
    :
  else
    first_status=$?
    printf '失败：开发快档单元测试（退出码 %s），重跑一次以排除瞬时竞态\n' "$first_status" >&2
    sleep 1
    run_fast_python_regression || fail "开发快档单元测试两次均失败"
  fi
  printf '\nrelease-test: OK tree=%s fast=1\n' "$TREE"
  exit 0
fi

# 分支 A：隔离 SQLite 的 Python 回归（多分片并行；失败分片单独重跑一次）。
run_python_regression_branch() {
  trap - EXIT   # 清理只由父进程负责
  printf '\n==> Python 回归测试（多分片并行，隔离数据目录）\n'
  if run_python_regression; then
    printf '完成：Python 回归测试\n'
    return 0
  else
    first_status=$?
    printf '失败：Python 回归测试（退出码 %s）；失败分片已单独重跑一次\n' \
      "$first_status" >&2
    fail 'Python 回归测试失败（分片重跑后仍未通过）'
  fi
}

# 浏览器验收步骤：门禁已经准备并拥有 rehearsal 服务，这里只复用同一服务/连接并重载
# 确定性 fixture，不重启、不在退出时停服务（服务生命周期由本门禁在 cleanup 统一回收）。
# 步骤函数由 release_gate_run_browser_step 决定失败后是否重跑一次；它只看退出码：
# 21（基础设施故障）重跑一次并记 flake，20（断言/产品失败）与其它码绝不重跑。
run_core_browser_acceptance() {
  TROSA_BROWSER_REHEARSAL_PORT="$REHEARSAL_GATE_PORT" \
    TROSA_BROWSER_ACCEPTANCE_REUSE_REHEARSAL=1 \
    "$TREE/tools/browser_acceptance.sh"
}

run_core_browser_acceptance_retry() {
  # 每次调用都会生成新的 RUN_ID/RUN_TAG（启动器负责），所以重跑天然使用新的运行
  # 标识与验收记录标记，不会复用第一次可能残留的浏览器状态。
  run_core_browser_acceptance
}

run_inbox_browser_acceptance() {
  TROSA_INBOX_BROWSER_REHEARSAL_PORT="$REHEARSAL_GATE_PORT" \
    TROSA_INBOX_BROWSER_REUSE_REHEARSAL=1 \
    bash "$TREE/tools/inbox_browser_acceptance.sh"
}

run_inbox_browser_acceptance_retry() {
  # 同上：RUN_ID 在启动器内每次重新生成，重跑不复用第一次的标识。
  run_inbox_browser_acceptance
}

# 分支 B：真实 PostgreSQL rehearsal → 真实 Chromium 页面验收。与分支 A（SQLite）
# 和分支 C（扩展回归）互不依赖；同一门禁里 PostgreSQL 服务只起停一次。PostgreSQL
# rehearsal 不重跑（确定性）；两个 Chromium 步骤只对基础设施故障（退出码 21）重跑
# 一次并记入 flake 台账，断言失败（退出码 20）绝不重跑。
run_rehearsal_browser_branch() {
  trap - EXIT
  printf '\n==> PostgreSQL rehearsal（真实 loopback PostgreSQL）\n'
  TROSA_REHEARSAL_PORT="$REHEARSAL_GATE_PORT" CRM_ENV=rehearsal \
    "$PYTHON_BIN" "$TREE/tools/postgres_rehearsal.py" test \
    || fail 'PostgreSQL rehearsal failed; this gate never converts it to SKIP'
  printf '完成：PostgreSQL rehearsal\n'

  # 复用上面已在同一端口启动并迁移好的 rehearsal 服务/连接；浏览器验收只重载
  # 确定性 fixture（PostgreSQL 集成测试改动了数据），不再重启服务，也不在退出时
  # 停掉门禁拥有的服务。服务生命周期由本门禁统一回收（见 cleanup）。
  eval "$("$PYTHON_BIN" "$TREE/tools/postgres_rehearsal.py" env)"
  export TROSA_REHEARSAL_PORT="$REHEARSAL_GATE_PORT"

  printf '\n==> 真实 Chromium 页面验收（Customer → 沟通 → Today → Inbox → Search）\n'
  [[ -x "$TREE/tools/browser_acceptance.sh" ]] \
    || fail "找不到真实浏览器验收入口：$TREE/tools/browser_acceptance.sh"
  release_gate_run_browser_step '真实 Chromium 页面验收' "$TREE" \
    run_core_browser_acceptance run_core_browser_acceptance_retry \
    || fail '真实 Chromium 页面验收两次均失败；不会以 DOM/语法测试代替'
  printf '完成：真实 Chromium 页面验收\n'

  printf '\n==> 真实 Chromium Inbox 专项验收（Sela 续跑、手机遮挡、键盘与上传）\n'
  release_gate_run_browser_step 'Inbox 专项 Chromium 验收' "$TREE" \
    run_inbox_browser_acceptance run_inbox_browser_acceptance_retry \
    || fail 'Inbox 专项 Chromium 验收两次均失败；不能用通用页面流程替代'
  printf '完成：Inbox 专项 Chromium 验收\n'
}

# 分支 C：浏览器扩展回归。与 A/B 完全独立，因此并行执行。
run_extension_branch() {
  trap - EXIT
  printf '\n==> 浏览器扩展回归测试\n'
  (cd "$TREE/browser-extension" && npm test) || fail '浏览器扩展回归测试失败'
  printf '完成：浏览器扩展回归测试\n'
}

printf '\n==> 并行门禁：Python 回归 ∥ PostgreSQL/浏览器验收 ∥ 扩展回归（输出按分支分组）\n'
# 运行器同时等待所有分支；任一失败仍等待其余分支结束，不留下后台进程，退出码向上传播。
release_gate_run_parallel "$LOG_DIR" \
  run_python_regression_branch run_rehearsal_browser_branch run_extension_branch \
  || fail "门禁失败：Python 回归 / PostgreSQL 浏览器验收 / 扩展回归有分支未通过（见上方分支输出）"

printf '\nrelease-test: OK tree=%s\n' "$TREE"
