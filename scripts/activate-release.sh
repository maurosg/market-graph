#!/usr/bin/env bash
# Run on the Zsolver server with the deployment lock held for the whole activation.
set -Eeuo pipefail

base="$1"
release_id="$2"
mode="$3"
[[ "$release_id" =~ ^[0-9]{8}T[0-9]{6}Z-[0-9]+$ ]]
[[ "$mode" == deploy || "$mode" == prepare || "$mode" == activate || "$mode" == rollback ]]
release="$base/releases/$release_id"
pending="$release/.activation-pending"

umask 077
exec 9>"$base/.deploy.lock"
flock -n 9 || { echo 'Un altro deploy di Market Graph è in corso.' >&2; exit 1; }
if [[ ! -f "$base/production.env" ]]; then
    echo "Configurare $base/production.env prima del deploy." >&2
    exit 1
fi
previous="$(readlink -f "$base/current" 2>/dev/null || true)"
# If a previous invocation stopped after switching current, finalize that release.
if [[ "${previous%/*}" == "$(readlink -f "$base/releases")" && -f "$previous/.activation-pending" ]]; then
    rm "$previous/.activation-pending"
fi
if [[ "$mode" == deploy || "$mode" == prepare ]]; then
    [[ -d "$release" && ! -L "$release" ]]
    touch "$pending"
    tar --no-same-owner --no-same-permissions -xzf "$release/app.tar.gz" -C "$release"
    rm "$release/app.tar.gz"
    find "$release" -type d -exec chmod 0755 {} +
    find "$release" -type f -exec chmod 0644 {} +
    read -r revision < "$release/source-revision"
    [[ "$revision" =~ ^[a-f0-9]{40}$ ]]
    printf 'RELEASE_ID=%s\nAPP_GIT_COMMIT=%s\n' "$release_id" "$revision" > "$release/release.env"
fi
[[ -f "$release/compose.prod.yaml" && -f "$release/release.env" && ! -L "$release" ]] || {
    echo "Release non disponibile: $release_id" >&2
    exit 1
}

compose() {
    local directory="$1"
    shift
    # Keep Compose from reading the activation script streamed over SSH.
    docker compose -p market-graph \
        --env-file "$base/production.env" --env-file "$directory/release.env" \
        -f "$directory/compose.prod.yaml" "$@" </dev/null
}
if [[ "$mode" == rollback && -e "$pending" ]]; then
    echo "La release $release_id non ha completato l'attivazione." >&2
    exit 1
fi
if [[ "$mode" == activate && "$release" != "$previous" ]]; then
    touch "$pending"
fi
compose "$release" config --quiet
if [[ "$mode" == deploy || "$mode" == prepare ]]; then
    compose "$release" build
fi
if [[ "$mode" == prepare ]]; then
    echo "Release $release_id pronta per l'attivazione."
    exit 0
fi

restore() {
    local status=$?
    trap - ERR
    compose "$release" logs --no-color --tail 60 backend >&2 || true
    echo 'Attivazione fallita. Ripristino di Market Graph.' >&2
    if [[ -f "$previous/compose.prod.yaml" ]]; then
        compose "$previous" up -d --wait --wait-timeout 120 || echo 'Ripristino automatico fallito.' >&2
    else
        compose "$release" stop || echo 'Arresto automatico fallito.' >&2
    fi
    exit "$status"
}
trap restore ERR
compose "$release" up -d --wait --wait-timeout 120 --pull never
ln -sfn "$release" "$base/current.next"
mv -Tf "$base/current.next" "$base/current"
trap - ERR
if ! rm -f "$pending"; then
    echo 'Release attiva. Impossibile aggiornare lo stato per la rotazione.' >&2
    exit 1
fi

# A rollback changes current within the existing pool. Leave rotation to the next activation.
if [[ "$mode" != rollback ]] && ! python3 "$release/production/retain_releases.py" "$base" --app market-graph --keep 3; then
    echo 'Pulizia delle vecchie release non completata.' >&2
fi
echo "Market Graph attiva alla release $release_id. Per il primo deploy completare la procedura HTTPS."
