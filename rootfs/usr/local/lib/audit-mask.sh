# shellcheck shell=bash
# mask_secrets: stdin to stdout with typed secrets replaced, by the same rules the
# prompt server uses (app/server/audit-mask.js says what they cannot recognise).
# Text that cannot be masked is withheld, never passed through.

# The core's app/: beside rootfs/ in the source tree, /opt/agent-console in an image.
audit_mask_js="${BASH_SOURCE[0]%/*}/../../../../app/server/audit-mask.js"
[ -f "${audit_mask_js}" ] || audit_mask_js=/opt/agent-console/server/audit-mask.js

mask_secrets() {
    local out
    if out="$(node -e 'const [, file] = process.argv;
        process.stdout.write(require(file).maskSecrets(require("node:fs").readFileSync(0, "utf8")))' \
        "$(cd "${audit_mask_js%/*}" && pwd)/audit-mask.js" 2>/dev/null)"; then
        printf '%s' "${out}"
    else
        printf '(withheld: it could not be checked for secrets)'
    fi
}
