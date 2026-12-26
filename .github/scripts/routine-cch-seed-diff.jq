# Input: GET /repos/{owner}/{repo}/pulls/{number}/files
# Output: true only when the PR maps new versions to a seed constant that
# already exists (and optionally re-pins WORKER_VERSION). A new seed value, or
# any other edit, needs a human.
def changed_lines: (.patch // "") | split("\n") | map(select(test("^[-+]")));

length == 1
and .[0].filename == "packages/gateway/src/cch.ts"
and .[0].status == "modified"
and (.[0] | (changed_lines | length) == .additions + .deletions)
and (.[0] | changed_lines | any(startswith("+  \"")))
and (.[0] | changed_lines | all(
  test("^\\+  \"[0-9]+\\.[0-9]+\\.[0-9]+\": SEED_[0-9_]+,$")
  or test("^[-+]const WORKER_VERSION = \"[0-9]+\\.[0-9]+\\.[0-9]+\";$")
))
