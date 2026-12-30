#!/bin/sh
# Run the teacher copy in the CNB job checkout. Only Git objects and private
# review refs are fetched. No checkout, student scripts, tags or submodules.
set -eu
export LC_ALL=C GIT_NO_REPLACE_OBJECTS=1 GIT_TERMINAL_PROMPT=0
teacher=$1
work=$(mktemp -d "$teacher/scan.XXXXXXXX")
head=$(git rev-parse --verify HEAD)
prefix="refs/agentos-review/heads/${work##*/}"
git --git-dir="$teacher" log --all --format='%H %T' > "$work/teacher"
test -s "$work/teacher"

# Use the checkout's normal CNB access. A new namespace keeps stale refs
# from previous jobs out of this run. Do not interpolate Issue text.
fetch_heads() {
  git -c core.hooksPath=/dev/null fetch --atomic --quiet --no-tags --refmap= \
    --no-write-fetch-head --no-recurse-submodules "$@" "+refs/heads/*:$prefix/*" 2>/dev/null
}
set --
if [ "$(git rev-parse --is-shallow-repository)" = true ]; then
  set -- --unshallow
fi
coverage=all-heads
if fetch_heads "$@" origin || fetch_heads "$@" "https://cnb.cool/$CNB_REPO_SLUG_LOWERCASE"; then
  git for-each-ref --format='%(objectname) %(refname:strip=4)' "$prefix/" > "$work/heads"
  if [ ! -s "$work/heads" ]; then coverage=checkout-only; fi
else
  coverage=checkout-only
  : > "$work/heads"
fi
# A fork PR or a concurrent push may leave HEAD outside remote branch tips.
if ! grep -q "^$head " "$work/heads"; then
  printf '%s %s\n' "$head" '(checkout)' >> "$work/heads"
fi

# Git ref names cannot contain whitespace. Keep names in the data column
# only. Every Git comparison below uses full object IDs.
printf 'coverage\t%s\n' "$coverage"
printf 'status\tbranch\tcommit\tteacherBase\tdiffBase\thints\n'
while read -r tip branch; do
  tree=$(git rev-parse "$tip^{tree}")
  match=$(awk -v t="$tree" -v c="$tip" '$2==t {same=$1; if ($1==c) exit} END {print same}' "$work/teacher")
  if [ -n "$match" ]; then
    printf 'template\t%s\t%s\t%s\t-\t-\n' "$branch" "$tip" "$match"
    continue
  fi
  if [ -f "$work/$tree" ]; then
    printf 'duplicate\t%s\t%s\t-\t%s\t-\n' "$branch" "$tip" "$(cat "$work/$tree")"
    continue
  fi
  printf '%s\n' "$tip" > "$work/$tree"

  # The nearest teacher snapshot identifies the course base. If an earlier
  # student branch is already being reviewed, count only the new delta here.
  git log --topo-order --format='%H %T' "$tip" > "$work/history"
  bases=$(awk '
    FILENAME==ARGV[1] {teacher[$2]=1; next}
    FILENAME==ARGV[2] {tips[$1]=1; next}
    FNR==1 {current=$2; next}
    $2 in teacher {base=$1; exit}
    !parent && $2!=current && ($1 in tips) {parent=$1}
    END {print (base ? base : "-"), (parent ? parent : (base ? base : "-"))}
  ' "$work/teacher" "$work/heads" "$work/history")
  base=${bases% *}
  delta=${bases#* }
  if [ "$delta" = - ]; then
    git ls-tree -r --name-only "$tip" > "$work/paths"
  else
    git diff --no-ext-diff --no-textconv --no-renames --name-only "$delta" "$tip" -- > "$work/paths"
  fi
  hints=$(awk '
    /^src\/exercises\/(parse-text|build-reply)\.ts$/ {lesson[1]=1; next}
    /^src\/exercises\/(parse-event|summarize-run)\.ts$/ {lesson[2]=1; next}
    /^src\/exercises\/(conversation-key|plan-session)\.ts$/ {lesson[3]=1; next}
    /^src\/exercises\/(select-context|pack-context)\.ts$/ {lesson[4]=1; next}
    /^(docs|test|tests|exercises)\// || /\.(md|rst|txt)$/ {next}
    {other=1}
    END {
      for (i=1;i<=4;i++) if (lesson[i]) s=s "0" i ","
      if (other) s=s "project,"
      print s ? substr(s,1,length(s)-1) : "support"
    }
  ' "$work/paths")
  printf 'candidate\t%s\t%s\t%s\t%s\t%s\n' "$branch" "$tip" "$base" "$delta" "$hints"
done < "$work/heads"
