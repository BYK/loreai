#!/usr/bin/env bash
# Usage: macos-runner-missing.sh <job name prefix>
#
# Succeeds only if every job of this run whose name starts with the prefix
# either passed or is a macOS job that GitHub gave up on because it had no
# machine for it. Such a job tested nothing, so its result says nothing about
# the change. Any other outcome fails, including a job that started, a job
# that someone cancelled, and an API error.
#
# Needs GH_TOKEN with `actions: read` and `checks: read`.
set -euo pipefail

export JOB_PREFIX="${1:?job name prefix required}"

not_passed=$(gh api --paginate \
  "repos/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID/attempts/$GITHUB_RUN_ATTEMPT/jobs?per_page=100" \
  --jq '.jobs[]
    | select((.name | startswith(env.JOB_PREFIX)) and .conclusion != "success")
    | [
        .id,
        (.conclusion == "cancelled"
          and (.labels | any(startswith("macos")))
          and (.runner_id // 0) == 0),
        .name
      ]
    | @tsv')

if [ -z "$not_passed" ]; then
  echo "No unsuccessful job starts with '$JOB_PREFIX'." >&2
  exit 1
fi

while IFS=$'\t' read -r id never_started name; do
  if [ "$never_started" != "true" ]; then
    echo "$name did not pass, and it was not waiting for a macOS machine." >&2
    exit 1
  fi
  # A queued job that a person or a newer run cancels looks the same in the
  # jobs API. Only this annotation says that GitHub had no machine.
  no_machine=$(gh api "repos/$GITHUB_REPOSITORY/check-runs/$id/annotations?per_page=100" \
    --jq 'any(.[]; .message | contains("was not acquired by Runner"))')
  if [ "$no_machine" != "true" ]; then
    echo "$name was cancelled for another reason than a missing machine." >&2
    exit 1
  fi
  echo "GitHub had no machine for $name."
done <<< "$not_passed"
