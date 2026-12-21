{ repo, name }:
let
  office = builtins.getFlake "git+file://${repo}?rev=3455cbbfeb73da5f9515988d044e450a0aca162c";
  bot = office.lib.mkOffice {
    inputs = { inherit office; self = office; };
    modules = [ office.homeModules.cloud-bot ({ pkgs, ... }: {
      home.stateVersion = "26.11";
      i18n.glibcLocales = pkgs.glibcLocales;
      home.packages = [ pkgs.bun pkgs.gitMinimal ];
      office = {
        inherit name;
        toolsLock = ./tools.lock.json;
        opencode.server.passwordSecret = "password";
        secrets.password.path = "/state/password";
        opencode.settings.skills = [ "/state/inputs/skills" ];
        opencode.server.hostname = "127.0.0.1";
      };
    }) ];
  };
  inherit (bot) pkgs;
  args = office.lib.ociImage (pkgs // { dockerTools.streamLayeredImage = x: x; }) bot;
  spec = pkgs.writeText "throwaway-spec" (builtins.toJSON {
    inherit (args) config name tag contents extraCommands fakeRootCommands;
  });
  closure = pkgs.closureInfo { rootPaths = [ spec ]; };
  root = pkgs.symlinkJoin {
    name = "throwaway-root";
    paths = args.contents;
    postBuild = ''
      cd "$out"
      ${args.extraCommands}
    '';
  };
in {
  stock = office.lib.ociImage pkgs bot;
  image = assert args.fakeRootCommands == "chown 1000:1000 ./state"; pkgs.writeShellScript "throwaway-stream" ''
    set -eu
    export PATH=${pkgs.lib.makeBinPath [ pkgs.coreutils pkgs.gnutar pkgs.jq pkgs.gnugrep ]}
    tmp=$(mktemp -d)
    trap 'rm -rf "$tmp"' EXIT
    cd "$tmp"
    mkdir root
    cp -r --no-preserve=mode ${root}/. root/
    cd root
    if test -L etc; then
      target=$(readlink etc)
      unlink etc
      mkdir etc
      ln -s "$target/profile.d" etc/profile.d
    fi
    chmod 1777 tmp
    tar --sort=name --numeric-owner --mtime=@1 --owner=0 --group=0 --hard-dereference \
      --exclude=./state -cf ../layer.tar .
    tar --numeric-owner --mtime=@1 --owner=1000 --group=1000 -rf ../layer.tar ./state
    cd ..
    sedfile="$tmp/paths"
    grep -vxF ${spec} ${closure}/store-paths | cut -c2- >"$sedfile"
    tar --sort=name --numeric-owner --mtime=@1 --owner=0 --group=0 --hard-dereference \
      -rf layer.tar -C / -T "$sedfile"
    hash=$(sha256sum layer.tar | cut -d' ' -f1)
    jq -c --arg hash "sha256:$hash" '{architecture:"amd64",os:"linux",config,rootfs:{type:"layers",diff_ids:[$hash]}}' ${spec} >config.json
    jq -c '[{Config:"config.json", RepoTags:[(.name+":"+.tag)],Layers:["layer.tar"]}]' ${spec} >manifest.json
    tar -cf - manifest.json config.json layer.tar
  '';
}
