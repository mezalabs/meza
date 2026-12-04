# Supplementary read-only count; print no count unless every listing succeeded.
set -efu
: "${1:?supply the smoke project suffix(es)}"
total=0
count_ids() {
    rows=$(docker -H unix:///run/docker.sock "$@") || exit 1
    for row in $rows; do total=$((total + 1)); done
}
for suffix do
    project=meza-smoke-$suffix
    filter=label=com.docker.compose.project=$project
    count_ids container ls -aq --filter "$filter"
    count_ids network ls -q --filter "$filter"
    count_ids volume ls -q --filter "$filter"
    count_ids image ls -q "$project:local"
done
printf '%s\n' "$total"
