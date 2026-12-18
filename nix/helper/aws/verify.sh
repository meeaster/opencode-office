set -euo pipefail
archive=$1
signature=$2
key=$3
fingerprint=$4
sha256=$5
echo "$sha256  $archive" | sha256sum -c -
export GNUPGHOME
GNUPGHOME=$(mktemp -d)
trap 'rm -rf "$GNUPGHOME"' EXIT
gpg=(gpg --no-options --batch --no-autostart --no-auto-key-retrieve)
"${gpg[@]}" --import "$key"
"${gpg[@]}" --status-fd 1 --verify "$signature" "$archive" |
  awk -v signer="$fingerprint" '
    $2 == "NEWSIG" { count++ }
    $2 == "GOODSIG" { good++ }
    $2 == "VALIDSIG" && $3 == signer && $12 == signer && $10 == "10" && $11 == "00" { valid++ }
    END { exit !(count == 1 && good == 1 && valid == 1) }
  '
