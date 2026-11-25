#!/usr/bin/env bash
#
# The GitHub repository settings this release pipeline depends on, as code.
#
#   bash tools/repo-settings.sh            apply them (idempotent; needs admin)
#   bash tools/repo-settings.sh --check    report drift, exit 1 if any
#
# `npm run release` runs the --check form in its pre-flight, so a release
# cannot start under settings that would let it land unchecked. SECURITY.md
# used to carry a table of these settings with the note "they do not travel
# with the code"; this file is how they travel now. Re-run it after a fork,
# a migration, or any change made in the web UI.
#
# What it sets, and why:
#
#   Merge settings
#     allow_auto_merge            release.js enables auto-merge on the release
#                                 PR; GitHub merges when the checks pass, so
#                                 nobody waits on a page or clicks a button
#     squash only                 one commit per release on main; merge
#                                 commits and rebase merges are turned off so
#                                 the PR cannot land any other way
#     squash title/body = PR      the squash commit's message is the PR title
#                                 and body release.js wrote from the CHANGELOG,
#                                 not a concatenation of branch commits (which
#                                 would also collect any Co-authored-by
#                                 trailer a branch commit happened to carry)
#     delete_branch_on_merge      the release branch is gone from the remote
#                                 once it lands; only main persists there
#
#   Secret scanning push protection
#     a push containing a known token format is rejected before it lands,
#     with a bypass that asks for a reason
#
#   Ruleset on the default branch (enforced for everyone; no bypass list)
#     pull_request                 main changes only through a PR
#     required_status_checks       the PR merges only when CI (Node 22 and
#                                  24) and CodeQL have passed on its head
#                                  commit, and the branch is current with main
#     non_fast_forward, deletion   no force-push, no deleting main
#     required_linear_history      squash merges only, so main stays one
#                                  commit per release
#
# Not set here, by choice: required reviewers (one maintainer, and a review
# requirement would mean clicking), and signed commits (GitHub signs the
# squash commit it creates; requiring signatures on branch commits would add
# key management for no gain while main is PR-only).

set -euo pipefail

REPO="deftio/bitwrench"
OWNER_ACCOUNT="deftio"          # the gh account that owns this repository
RULESET_NAME="bitwrench-main"
OLD_RULESET_NAME="bitwrench-basic"   # pre-2.1.17 name; upgraded in place
ACTIONS_APP_ID=15368            # GitHub Actions; pins the checks to that app
MODE="apply"
[ "${1:-}" = "--check" ] && MODE="check"

fail() { echo "repo-settings: $*" >&2; exit 1; }
command -v gh >/dev/null || fail "gh CLI not found (brew install gh)"
command -v jq >/dev/null || fail "jq not found (brew install jq)"

ACCOUNT="$(gh api user --jq .login 2>/dev/null || true)"
[ "$ACCOUNT" = "$OWNER_ACCOUNT" ] || fail "gh is authenticated as '${ACCOUNT:-nobody}', this repository is owned by $OWNER_ACCOUNT (gh auth switch -u $OWNER_ACCOUNT)"

# ── Desired state ────────────────────────────────────────────────────────

REPO_SETTINGS='{
  "allow_auto_merge": true,
  "allow_squash_merge": true,
  "allow_merge_commit": false,
  "allow_rebase_merge": false,
  "squash_merge_commit_title": "PR_TITLE",
  "squash_merge_commit_message": "PR_BODY",
  "delete_branch_on_merge": true
}'
PUSH_PROTECTION='{"security_and_analysis":{"secret_scanning_push_protection":{"status":"enabled"}}}'

RULESET="$(jq -n --arg name "$RULESET_NAME" --argjson app "$ACTIONS_APP_ID" '{
  name: $name,
  target: "branch",
  enforcement: "active",
  bypass_actors: [],
  conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
  rules: [
    { type: "deletion" },
    { type: "non_fast_forward" },
    { type: "required_linear_history" },
    { type: "pull_request", parameters: {
        required_approving_review_count: 0,
        dismiss_stale_reviews_on_push: false,
        require_code_owner_review: false,
        require_last_push_approval: false,
        required_review_thread_resolution: false,
        allowed_merge_methods: ["squash"] } },
    { type: "required_status_checks", parameters: {
        strict_required_status_checks_policy: true,
        do_not_enforce_on_create: false,
        required_status_checks: [
          { context: "build-and-test (22)", integration_id: $app },
          { context: "build-and-test (24)", integration_id: $app },
          { context: "Analyze (javascript)", integration_id: $app } ] } }
  ]
}')"

# ── Check ────────────────────────────────────────────────────────────────

DRIFT=0
report() {  # report <label> <expected> <actual>
  if [ "$2" = "$3" ]; then echo "  ok     $1 = $3"; else echo "  DRIFT  $1: expected $2, is $3"; DRIFT=1; fi
}

check() {
  echo "repo-settings: checking $REPO"
  local repo; repo="$(gh api "repos/$REPO")"
  for k in $(echo "$REPO_SETTINGS" | jq -r 'keys[]'); do
    report "$k" "$(echo "$REPO_SETTINGS" | jq -r ".$k")" "$(echo "$repo" | jq -r ".$k")"
  done
  report "secret_scanning_push_protection" "enabled" \
    "$(echo "$repo" | jq -r '.security_and_analysis.secret_scanning_push_protection.status')"

  local id; id="$(gh api "repos/$REPO/rulesets" --jq ".[] | select(.name==\"$RULESET_NAME\") | .id" | head -1)"
  if [ -z "$id" ]; then
    echo "  DRIFT  ruleset '$RULESET_NAME': missing"; DRIFT=1; return
  fi
  local have; have="$(gh api "repos/$REPO/rulesets/$id")"
  report "ruleset.enforcement" "active" "$(echo "$have" | jq -r .enforcement)"
  report "ruleset.targets" '["~DEFAULT_BRANCH"]' "$(echo "$have" | jq -c '.conditions.ref_name.include')"
  report "ruleset.bypass_actors" "0" "$(echo "$have" | jq '.bypass_actors | length')"
  report "ruleset.rules" "$(echo "$RULESET" | jq -c '[.rules[].type] | sort')" "$(echo "$have" | jq -c '[.rules[].type] | sort')"
  report "ruleset.required_checks" \
    "$(echo "$RULESET" | jq -c '[.rules[] | select(.type=="required_status_checks") | .parameters.required_status_checks[].context] | sort')" \
    "$(echo "$have" | jq -c '[.rules[] | select(.type=="required_status_checks") | .parameters.required_status_checks[].context] | sort')"
  report "ruleset.strict_checks" "true" \
    "$(echo "$have" | jq -r '.rules[] | select(.type=="required_status_checks") | .parameters.strict_required_status_checks_policy')"
  report "ruleset.merge_methods" '["squash"]' \
    "$(echo "$have" | jq -c '.rules[] | select(.type=="pull_request") | .parameters.allowed_merge_methods // []')"
}

# ── Apply ────────────────────────────────────────────────────────────────

apply() {
  echo "repo-settings: applying to $REPO as $ACCOUNT"
  echo "$REPO_SETTINGS" | gh api -X PATCH "repos/$REPO" --input - >/dev/null
  echo "  merge settings applied"
  echo "$PUSH_PROTECTION" | gh api -X PATCH "repos/$REPO" --input - >/dev/null
  echo "  secret scanning push protection enabled"
  local id
  id="$(gh api "repos/$REPO/rulesets" --jq ".[] | select(.name==\"$RULESET_NAME\" or .name==\"$OLD_RULESET_NAME\") | .id" | head -1)"
  if [ -n "$id" ]; then
    echo "$RULESET" | gh api -X PUT "repos/$REPO/rulesets/$id" --input - >/dev/null
    echo "  ruleset $id updated as '$RULESET_NAME'"
  else
    echo "$RULESET" | gh api -X POST "repos/$REPO/rulesets" --input - >/dev/null
    echo "  ruleset '$RULESET_NAME' created"
  fi
}

[ "$MODE" = "apply" ] && apply
check
if [ "$DRIFT" = 1 ]; then
  echo "repo-settings: settings have drifted; fix with:  bash tools/repo-settings.sh" >&2
  exit 1
fi
echo "repo-settings: all settings as recorded"
