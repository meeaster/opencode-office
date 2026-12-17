{ pkgs, recipe, pin }:
let
  inherit (pkgs) lib;
  inherit (pkgs.stdenv.hostPlatform) system;
  inherit (recipe) id bins smoke;
  inherit (pin) version;
  fail = reason: throw "office.tools: ${id} (${system}): ${reason}; run office update";
  platform = recipe.systems.${system} or (fail "unsupported platform");
  locked = pin.systems.${system} or (fail "missing tools.lock.json entry");
  npm = recipe.kind == "npm";
  asset = lib.replaceStrings [ "{version}" ] [ version ] platform.asset;
  url = if npm then "https://registry.npmjs.org/${asset}/-/${baseNameOf asset}-${version}.tgz"
    else "https://github.com/${recipe.feed}/releases/download/${asset}";
  sri = if npm then "sha512-[A-Za-z0-9+/]{86}==" else "sha256-[A-Za-z0-9+/]{43}=";
  # policy admit adds this flat fixed output. Even online, a store miss
  # must never turn evaluation or a build into a second acquisition path.
  source = pkgs.runCommand "source" {
    outputHash = locked.hash;
    outputHashMode = "flat";
    outputHashAlgo = if npm then "sha512" else "sha256";
    allowSubstitutes = false;
  } ''
    echo "Missing staged ${id} ${version}; run office policy admit" >&2
    exit 1
  '';
  adapter = ../modules/tools/recipes + "/${id}/default.nix";
  patch = if builtins.pathExists adapter then import adapter pkgs else ''
    # Unnecessary RPATH edits corrupt the embedded Claude and OpenCode bundles.
    if "$pf" --print-needed "$bin" | grep -Eq '^lib(gcc_s|stdc[+][+])\.'; then
      "$pf" --set-rpath ${pkgs.stdenv.cc.cc.lib}/lib "$bin"
    fi
    "$pf" --set-interpreter ${pkgs.stdenv.cc.bintools.dynamicLinker} "$bin"
  '';
  main = lib.head bins;
  member = bin: if bin == main then platform.member else "${dirOf platform.member}/${bin}";
  install = bin: ''
    bin="$out/bin/${bin}"
    install -Dm755 ${if platform.format == "binary" then ''"$src"'' else lib.escapeShellArg (member bin)} "$bin"
    if "$pf" --print-interpreter "$bin" >/dev/null 2>&1; then
      ${patch}
    fi
  '';
in
if builtins.match "[0-9]+[.][0-9]+[.][0-9]+" (pin.version or "") == null ||
   builtins.match "[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]+([.][0-9]+)?Z" (pin.published or "") == null
then fail "invalid version or publisher time"
else if (locked.url or null) != url || builtins.match sri (locked.hash or "") == null
then fail "publisher URL or integrity mismatch"
else pkgs.stdenvNoCC.mkDerivation {
  pname = id;
  inherit version;
  src = source;
  passthru.provenance = {
    inherit version url;
    inherit (locked) hash;
    source = if npm then "npm" else "upstream-release";
    releaseDate = pin.published;
  };
  # Explicit phases: never strip or rewrite a bundled program during fixup.
  phases = [ "installPhase" "installCheckPhase" ];
  installPhase = ''
    ${if platform.format == "binary" then "" else if lib.elem platform.format [ "tar.gz" "tgz" ]
      then ''tar xzf "$src"'' else fail "unsupported format ${platform.format}"}
    pf=${pkgs.patchelf}/bin/patchelf
    ${lib.concatMapStrings install bins}
  '';
  doInstallCheck = true;
  installCheckPhase = ''
    # OpenCode creates $TMPDIR/opencode; the archive also extracts a file of that name.
    export TMPDIR="$TMPDIR/smoke" DISABLE_AUTOUPDATER=1 OPENCODE_DISABLE_AUTOUPDATE=1
    mkdir -p "$TMPDIR"
    export HOME="$TMPDIR"
    result=$(timeout 30 "$out/bin/${lib.head smoke}" ${lib.escapeShellArgs (lib.tail smoke)})
    echo "$result"
    grep -Eq "(^|[[:space:]])v?''${version//./[.]}([[:space:]]|$)" <<<"$result"
  '';
  meta = { mainProgram = main; platforms = lib.attrNames recipe.systems; };
}
