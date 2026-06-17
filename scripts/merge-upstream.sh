#!/bin/bash
#
# 将 outline/outline 官方 main 合并到 fork 的集成测试分支 integrate/upstream。
# 在 integrate 上解冲突、跑测试通过后，再手动合入 main 部署。
#
# 用法:
#   ./scripts/merge-upstream.sh           # fetch + merge upstream/main
#   ./scripts/merge-upstream.sh --dry-run # 只 fetch，显示落后/领先提交数
#
# 推荐流程:
#   0. 阅读 docs/FORK_CUSTOMIZATIONS.md（定制清单与易冲突文件）
#   1. ./scripts/merge-upstream.sh
#   2. 解冲突 → yarn install → 冒烟测试
#   3. git checkout main && git merge integrate/upstream
#   4. git push my_outline main

set -euo pipefail

INTEGRATE_BRANCH="integrate/upstream"
UPSTREAM_REMOTE="upstream"
UPSTREAM_BRANCH="main"
DEPLOY_BRANCH="main"
INTEGRATION_REMOTE="${INTEGRATION_REMOTE:-my_outline}"

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

info() {
  echo -e "${GREEN}==>${NC} $*"
}

warn() {
  echo -e "${YELLOW}warn:${NC} $*"
}

fail() {
  echo -e "${RED}error:${NC} $*" >&2
  exit 1
}

usage() {
  sed -n '2,14p' "$0"
}

dry_run=0
if [[ "${1:-}" == "--dry-run" ]]; then
  dry_run=1
elif [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  usage
  exit 0
elif [[ -n "${1:-}" ]]; then
  fail "unknown argument: $1 (use --help)"
fi

repo_root="$(git rev-parse --show-toplevel 2>/dev/null)" || fail "not inside a git repository"
cd "$repo_root"

if ! git remote get-url "$UPSTREAM_REMOTE" >/dev/null 2>&1; then
  fail "remote '$UPSTREAM_REMOTE' not found. Add it with:\n  git remote add upstream https://github.com/outline/outline.git"
fi

if [[ -n "$(git status --porcelain)" ]]; then
  fail "working tree is not clean. Commit or stash changes before merging upstream."
fi

info "Fetching ${UPSTREAM_REMOTE}/${UPSTREAM_BRANCH}..."
git fetch "$UPSTREAM_REMOTE" "$UPSTREAM_BRANCH"

behind_count="$(git rev-list --count HEAD.."${UPSTREAM_REMOTE}/${UPSTREAM_BRANCH}" 2>/dev/null || echo 0)"
ahead_count="$(git rev-list --count "${UPSTREAM_REMOTE}/${UPSTREAM_BRANCH}"..HEAD 2>/dev/null || echo 0)"

info "Current branch: $(git branch --show-current)"
info "Fork-only commits (not in upstream): ${ahead_count}"
info "Upstream commits not in HEAD: ${behind_count}"

if [[ "$dry_run" -eq 1 ]]; then
  info "Dry run complete. No merge performed."
  exit 0
fi

if [[ "$behind_count" -eq 0 ]]; then
  info "Already up to date with ${UPSTREAM_REMOTE}/${UPSTREAM_BRANCH}."
  exit 0
fi

if git show-ref --verify --quiet "refs/heads/${INTEGRATE_BRANCH}"; then
  info "Checking out ${INTEGRATE_BRANCH}..."
  git checkout "$INTEGRATE_BRANCH"
  git merge "$DEPLOY_BRANCH" --no-edit || fail "failed to sync ${INTEGRATE_BRANCH} with ${DEPLOY_BRANCH}. Resolve conflicts on ${INTEGRATE_BRANCH} first."
else
  info "Creating ${INTEGRATE_BRANCH} from ${DEPLOY_BRANCH}..."
  git checkout -b "$INTEGRATE_BRANCH" "$DEPLOY_BRANCH"
fi

info "Merging ${UPSTREAM_REMOTE}/${UPSTREAM_BRANCH} into ${INTEGRATE_BRANCH}..."
if git merge "${UPSTREAM_REMOTE}/${UPSTREAM_BRANCH}" --no-edit; then
  info "Merge succeeded with no conflicts."
else
  echo ""
  warn "Merge has conflicts. Resolve them, then:"
  echo "  git add <files>"
  echo "  git commit"
  echo "  yarn install"
  echo "  # run smoke tests (SSO, search, group sync, mermaid)"
  echo "  git checkout ${DEPLOY_BRANCH}"
  echo "  git merge ${INTEGRATE_BRANCH}"
  echo "  git push ${INTEGRATION_REMOTE} ${DEPLOY_BRANCH}"
  echo ""
  warn "Files with conflicts:"
  git diff --name-only --diff-filter=U || true
  echo ""
  warn "Fork-specific files that often conflict:"
  echo "  package.json"
  echo "  yarn.lock"
  echo "  plugins/search-postgres/server/PostgresSearchProvider.ts"
  echo "  plugins/oidc/server/auth/oidcRouter.ts"
  echo "  shared/editor/extensions/Mermaid.ts"
  exit 1
fi

echo ""
info "Next steps:"
echo "  1. yarn install"
echo "  2. Smoke test: SSO login, Meilisearch search, OIDC group sync, Mermaid diagrams"
echo "  3. git checkout ${DEPLOY_BRANCH}"
echo "  4. git merge ${INTEGRATE_BRANCH}"
echo "  5. git push ${INTEGRATION_REMOTE} ${DEPLOY_BRANCH}"
echo ""
info "Optional: push integration branch for backup:"
echo "  git push -u ${INTEGRATION_REMOTE} ${INTEGRATE_BRANCH}"
