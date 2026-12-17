owner
cp "$TESTS"/fixtures/engine-{vm.nix,init.sh} .
cp "$TESTS/fixtures/engine-docker.nix" office.nix
mods="tun bridge veth br_netfilter nf_tables nft_chain_nat nft_masq nft_compat xt_addrtype xt_conntrack xt_MASQUERADE xt_tcpudp xt_nat nft_nat af_packet nf_conntrack_netlink"
for mod in $mods; do
  sed -i "s/\"ext4\"/\"$mod\" \"ext4\"/" engine-vm.nix
  sed -i "s/ ext4;/ $mod ext4;/" engine-init.sh
done
commit engine
gen=$(build)
source "$TESTS/fixtures/engine-run.bash"
cat >"$HOME/guest/setup" <<'EOF2'
echo 'dev:100000:65536' | tee /etc/subuid >/etc/subgid
echo '127.0.0.1 localhost' >/etc/hosts
touch /etc/resolv.conf
chmod 666 /dev/net/tun
mkdir -p /usr/local/lib/docker/cli-plugins
ln -s "$(command -v docker-compose)" /usr/local/lib/docker/cli-plugins/docker-compose
mkdir /suid
for tool in newuidmap newgidmap; do
  cp "$(command -v "$tool")" /suid/
  chmod 4755 "/suid/$tool"
done
export PATH=/suid:$PATH
EOF2
sed -i '/^if setpriv/i. /tests/setup' "$HOME/guest/session"
touch "$HOME/guest/inputs"
cp "$TESTS/fixtures/engine-manager.bash" "$HOME/guest/manager"
cp "$TESTS/fixtures/engine-docker.bash" "$HOME/guest/run"
mkdir "$HOME/archive"
(cd "$HOME/archive"; bun --no-install "$TESTS/fixtures/engine-image.mjs"; tar cf "$HOME/guest/executor.tar" blobs index.json oci-layout)
(cd /src; tar cf "$HOME/guest/source.tar" nix/helper nix/tests/fixtures/admission/state.mjs nix/tests/fixtures/engine-image.json nix/tests/fixtures/engine-ready.mjs nix/modules/executor/compose.ts nix/tests/scenarios/services-engine.bash packages/executor/compose.yaml)
boot 2030-01-01T09:00:00
