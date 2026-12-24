{ pkgs, recipe, pin, sourceOnly ? false }:
let
  inherit (pkgs) lib;
  inherit (pkgs.stdenv.hostPlatform) system;
  inherit (recipe) id bins smoke;
  inherit (pin) version;
  fail = reason: throw "office.tools: ${id} (${system}): ${reason}; run office update";
  platform = recipe.systems.${system} or (fail "unsupported platform");
  locked = pin.systems.${system} or (fail "missing tools.lock.json entry");
  npm = recipe.kind == "npm";
  cargo = recipe.kind == "cargo";
  binding = recipe.binding or null;
  native = import ./tool.nix {
    inherit pkgs;
    recipe = recipe // {
      id = "${id}-binding"; feed = binding; binding = null;
      systems.${system} = { asset = binding; };
    };
    pin = { inherit version; inherit (locked.binding) published; systems.${system} = locked.binding; };
  };
  expand = lib.replaceStrings [ "{version}" "{date}" ] [ version (builtins.substring 0 10 pin.published) ];
  asset = expand platform.asset;
  hex = builtins.convertHash { hash = locked.hash; hashAlgo = "sha256"; toHashFormat = "base16"; };
  url = if npm then "https://registry.npmjs.org/${asset}/-/${baseNameOf asset}-${version}.tgz"
    else if recipe.kind == "aws" || recipe.kind == "distribution" || recipe.kind == "rust" || cargo then asset
    else if recipe.kind == "browse" then lib.replaceStrings [ "{hash}" ] [ hex ] asset
    else "https://github.com/${recipe.feed}/releases/download/${asset}";
  sri = if npm then "sha512-[A-Za-z0-9+/]{86}==" else "sha256-[A-Za-z0-9+/]{43}=";
  # policy admit adds this flat fixed output. Even online, a store miss
  # must never turn evaluation or a build into a second acquisition path.
  source = stage locked;
  stage = file: pkgs.runCommand "source" {
    outputHash = file.hash;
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
  suffix = if id == "imagemagick" then "-[0-9]+"
    else if npm && id == "wrangler-dependency" then "(-[a-zA-Z0-9.-]+)?" else "";
  # Match the publisher's version field; a diagnostic or prerelease is not a stable version.
  smokePattern = {
    go = "^go version go@version@ ";
    jq = "^jq-@version@$";
    helm = "^v@version@([+]g[0-9a-f]+)?$";
    tsrs = "[(]tsrs @version@, ";
    zstd = "Zstandard CLI .* v@version@, ";
  }.${id} or "(^|[[:space:]])v?@version@([[:space:]]|$)";
  first = lib.replaceStrings [ "{version}" ] [ version ] platform.member;
  member = bin: if bin == main then first else "${dirOf first}/${bin}";
  windows = id == "agent-desktop-windows";
  sam = id == "aws-sam-cli";
  baku = id == "baku";
  unpack = {
    binary = "";
    "tar.gz" = ''tar xzf "$src"'';
    tgz = ''tar xzf "$src"'';
    "tar.xz" = ''tar xJf "$src"'';
    zip = ''${pkgs.unzip}/bin/unzip -q "$src"'';
    "tar.zst" = ''tar -I ${pkgs.zstd}/bin/zstd -xf "$src" --strip-components=1'';
  };
  install = bin: ''
    bin="$out/bin/${bin}"
    install -Dm755 ${if platform.format == "binary" then ''"$src"'' else lib.escapeShellArg (member bin)} "$bin"
    if "$pf" --print-interpreter "$bin" >/dev/null 2>&1; then
      ${patch}
    fi
  '';
in
if builtins.match ("[0-9]+[.][0-9]+[.][0-9]+" + suffix) (pin.version or "") == null ||
   builtins.match "[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]+([.][0-9]+)?Z" (pin.published or "") == null
then fail "invalid version or publisher time"
else if (locked.url or null) != url || builtins.match sri (locked.hash or "") == null
then fail "publisher URL or integrity mismatch"
else if id == "wrangler" || id == "wrangler-dependency" then
  if sourceOnly || id == "wrangler-dependency" then { src = source; }
  else import ../modules/tools/recipes/wrangler {
    inherit pkgs source locked version;
    inherit (pin) published;
  }
else if id == "aws-cli" then
  if sourceOnly then { src = source; }
  else import ../modules/aws/cli.nix { inherit pkgs; staged = source; inherit pin; }
else if id == "python" then
  if !lib.hasPrefix "3.15." version then fail "Python interpreter series requires review"
  else (pkgs.python315.overrideAttrs (old: {
    inherit version;
    src = source;
    # The staged file has no extension. Keep src immutable for the debug
    # output's source links and give tar the compression format explicitly.
    unpackPhase = ''
      runHook preUnpack
      tar xJf "$src"
      sourceRoot="Python-${version}"
      runHook postUnpack
    '';
    # 3.15.3 removed copymode. Rebase the locked input's venv permissions
    # patch on the new copyfile branch and check that recreation still works.
    patches = map (p:
      if lib.versionAtLeast version "3.15.3" && baseNameOf (toString p) == "virtualenv-permissions.patch"
      then ../modules/tools/recipes/python/venv.patch else p
    ) old.patches;
    postInstall = (old.postInstall or "") + ''
      "$out/bin/python3.15" -I -c 'import ssl, sqlite3, sys; assert sys.version.split()[0] == "${version}"'
      for run in 1 2; do "$out/bin/python3.15" -I -m venv --without-pip "$TMPDIR/test-venv"; done
      test -w "$TMPDIR/test-venv/bin/activate"
    '';
  })) // {
    src = source;
    inherit version;
    provenance = { inherit version url; inherit (locked) hash; source = "upstream-release"; releaseDate = pin.published; };
  }
else if recipe.kind == "rust" then
  let
    parts = [ locked ] ++ locked.components;
    evidence = map (file: {
      inherit version;
      inherit (file) hash url;
      source = "upstream-release";
      releaseDate = pin.published;
    }) parts;
    expected = map expand ([ platform.asset ] ++ platform.components);
  in if map (file: file.url) parts != expected || !(lib.all (file: builtins.match sri file.hash != null) parts)
     then fail "invalid Rust toolchain"
     else pkgs.callPackage ../pkgs/rust-windows.nix {
       inherit version;
       staged = { sources = map stage parts; pins = evidence; };
     }
else if cargo then
  let
    lock = builtins.readFile ../policy/cargo-fframes.lock;
    packages = (builtins.fromTOML lock).package;
    root = lib.findFirst (p: p.name == id && !(p ? source)) null packages;
    artifacts = map (p: "https://static.crates.io/crates/${p.name}/${p.name}-${p.version}.crate")
      (builtins.filter (p: p ? source) packages);
  in pkgs.rustPlatform.buildRustPackage {
    pname = id;
    inherit version;
    src = source;
    unpackPhase = ''
      runHook preUnpack
      tar xzf "$src"
      sourceRoot="${id}-${version}"
      runHook postUnpack
    '';
    cargoLock.lockFileContents = lib.replaceStrings
      [ "name = \"${id}\"\nversion = \"${root.version}\"" ]
      [ "name = \"${id}\"\nversion = \"${version}\"" ] lock;
    nativeBuildInputs = [ pkgs.pkg-config ];
    buildInputs = [ pkgs.openssl ];
    passthru.provenance = { inherit version url artifacts; hash = hex; source = "cargo"; releaseDate = pin.published; };
    doInstallCheck = true;
    installCheckPhase = ''"$out/bin/${id}" --help >/dev/null'';
  } // { src = source; }
else (if id == "zstd" then pkgs.stdenv else pkgs.stdenvNoCC).mkDerivation {
  pname = id;
  inherit version;
  src = source;
  passthru.provenance = {
    inherit version url;
    inherit (locked) hash;
    source = if npm then "npm" else "upstream-release";
    releaseDate = pin.published;
  } // lib.optionalAttrs (binding != null) { dependencies = [ native.provenance ]; }
    // lib.optionalAttrs (id == "twg") { inherit (locked) executableHash; };
  # Explicit phases: never strip or rewrite a bundled program during fixup.
  nativeBuildInputs = lib.optionals (sam || binding != null) [ pkgs.autoPatchelfHook ]
    ++ lib.optional (binding != null || lib.elem id [ "aws-cdk" "browse" "imagemagick" ]) pkgs.makeWrapper;
  buildInputs = lib.optionals sam [ pkgs.zlib pkgs.stdenv.cc.cc.lib pkgs.libxcrypt-legacy pkgs.libffi pkgs.openssl ]
    ++ lib.optional (binding != null) pkgs.stdenv.cc.cc.lib;
  dontStrip = true;
  phases = [ "installPhase" ] ++ lib.optional (sam || binding != null) "fixupPhase" ++ lib.optional (!(windows || baku)) "installCheckPhase";
  installPhase = (unpack.${platform.format} or (fail "unsupported format ${platform.format}")) + "\n" + (
    if windows then ''
      ${pkgs.file}/bin/file agent-desktop.exe | grep -E 'PE32[+] executable .*x86-64'
      install -Dm755 agent-desktop.exe "$out/agent-desktop.exe"
    '' else if sam then ''
      mkdir -p "$out/bin"
      mv dist "$out/dist"
      chmod -R u+w "$out/dist"
      ln -s "$out/dist/sam" "$out/bin/sam"
    '' else if baku then ''
      mkdir "$out"
      cp -r bin lib skills "$out/"
      test -s "$out/skills/baku/SKILL.md"
    '' else if id == "pre-commit" then ''
      # The zipapp unpacks itself into ~/.cache and runs a "#!/usr/bin/env python3" shim,
      # which a sandboxed build can't execute. Unpack it here and run the shim directly.
      mkdir -p "$out/bin"
      ${pkgs.python3}/bin/python3 -I -m zipfile -e "$src" "$out/zipapp"
      substituteInPlace "$out/zipapp/python" --replace-fail '#!/usr/bin/env python3' '#!${pkgs.python3}/bin/python3'
      chmod +x "$out/zipapp/python"
      # Git hooks written by "pre-commit install" must not need /usr/bin/env either. A store
      # path would break them after garbage collection, so find bash on PATH as env did.
      wheel=$(echo "$out"/zipapp/wheels/pre_commit-*.whl)
      ${pkgs.python3}/bin/python3 -I -m zipfile -e "$wheel" wheel
      rm "$wheel"
      mv wheel "$wheel"
      substituteInPlace "$wheel/pre_commit/resources/hook-tmpl" \
        --replace-fail '#!/usr/bin/env bash' $'#!/bin/sh\n[ -n "$BASH_VERSION" ] || exec bash "$0" "$@"'
      printf '#!%s\nexport PATH=%s/bin:$PATH\nexec %s/zipapp/python -mpre_commit "$@"\n' ${pkgs.runtimeShell} ${pkgs.python3} "$out" >"$out/bin/pre-commit"
      chmod +x "$out/bin/pre-commit"
    '' else if id == "yamllint" then ''
      mkdir -p "$out/bin"
      mv "yamllint-$version/yamllint" "$out/"
      cat >"$out/bin/yamllint" <<'PY'
      #!${pkgs.python3.withPackages (ps: [ ps.pathspec ps.pyyaml ])}/bin/python3 -I
      import os, sys
      sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.realpath(__file__))))
      from yamllint.cli import run
      run()
      PY
      chmod +x "$out/bin/yamllint"
    '' else if id == "oxfmt" then ''
      install -Dm755 ${lib.escapeShellArg first} "$out/bin/oxfmt"
      echo 'const x={answer:42}' >format.js
      "$out/bin/oxfmt" --write format.js
      grep -F 'answer: 42' format.js
    '' else if id == "imagemagick" then ''
      mkdir -p "$out/bin"
      bundle="ImageMagick-$version-portable-Q16-HDRI-linux-x64"
      cp -r "$bundle/etc/ImageMagick-7" "$out/"
      install -Dm755 "$bundle/bin/magick" "$out/bin/magick"
      ${pkgs.patchelf}/bin/patchelf --set-interpreter ${pkgs.stdenv.cc.bintools.dynamicLinker} \
        --set-rpath ${pkgs.stdenv.cc.cc.lib}/lib "$out/bin/magick"
      wrapProgram "$out/bin/magick" --set MAGICK_CONFIGURE_PATH "$out/ImageMagick-7"
      "$out/bin/magick" -size 8x4 xc:blue -resize 50% tiny.png
      test "$("$out/bin/magick" identify -format '%wx%h' tiny.png)" = 4x2
    '' else if id == "go" then ''
      mkdir -p "$out/bin"
      mv go "$out/go"
      ln -s "$out/go/bin/"{go,gofmt} "$out/bin/"
    '' else if id == "node" then ''
      mkdir -p "$out/bin"
      mv "node-v$version-linux-x64" "$out/node"
      ln -s "$out/node/bin/node" "$out/bin/node"
      for cli in npm npx; do
        printf '#!%s\nexec "%s/bin/node" "%s/node/lib/node_modules/npm/bin/%s-cli.js" "$@"\n' \
          ${pkgs.runtimeShell} "$out" "$out" "$cli" >"$out/bin/$cli"
        chmod +x "$out/bin/$cli"
      done
      ${pkgs.patchelf}/bin/patchelf --set-interpreter ${pkgs.stdenv.cc.bintools.dynamicLinker} \
        --set-rpath ${pkgs.stdenv.cc.cc.lib}/lib "$out/node/bin/node"
      HOME="$TMPDIR" "$out/bin/npm" --version
    '' else if binding != null then ''
      # Only the separately screened native package may populate node_modules.
      test ! -e package/node_modules && test ! -L package/node_modules || exit 1
      mkdir -p "$out/bin" "$out/${id}/node_modules/${binding}"
      tar xzf ${native.src} -C "$out/${id}/node_modules/${binding}" --strip-components=1
      cp -r package/. "$out/${id}/"
      ${lib.concatMapStrings (bin: ''
        makeWrapper ${pkgs.nodejs_26}/bin/node "$out/bin/${bin}" --add-flags "$out/${id}/bin/${bin}"
      '') bins}
    '' else if id == "aws-cdk" then ''
      mkdir -p "$out/bin"
      mv package "$out/"
      makeWrapper ${pkgs.nodejs_26}/bin/node "$out/bin/cdk" \
        --add-flags "$out/package/bin/cdk" --set CDK_DISABLE_VERSION_CHECK 1
    '' else ''
    ${lib.optionalString (id == "twg") ''
      echo ${lib.escapeShellArg "${locked.executableHash}  package/bin/twg"} | sha256sum --check
    ''}
    ${lib.optionalString (id == "zstd") ''make -C "zstd-$version/programs" -j"$NIX_BUILD_CORES" zstd''}
    pf=${pkgs.patchelf}/bin/patchelf
    ${lib.concatMapStrings install bins}
    ${lib.optionalString (id == "bun") ''ln -s bun "$out/bin/bunx"''}
    ${lib.optionalString (id == "browse") ''
      mv "$out/bin/browse" "$out/bin/.browse"
      makeWrapper "$out/bin/.browse" "$out/bin/browse" \
        --set OPENCODE_BROWSER_AUTO_UPDATE 0 --set OPENCODE_BROWSER_UPDATE_CHECK 0
    ''}
  '');
  # Windows interop and Baku's library environment live in their module wrappers.
  doInstallCheck = !(windows || baku);
  installCheckPhase = ''
    # OpenCode creates $TMPDIR/opencode; the archive also extracts a file of that name.
    export TMPDIR="$TMPDIR/smoke" DISABLE_AUTOUPDATER=1 OPENCODE_DISABLE_AUTOUPDATE=1
    mkdir -p "$TMPDIR"
    export HOME="$TMPDIR"
    export CHECKPOINT_DISABLE=1 SAM_CLI_TELEMETRY=0 GH_NO_UPDATE_NOTIFIER=1
    result=$(timeout 30 "$out/bin/${lib.head smoke}" ${lib.escapeShellArgs (lib.tail smoke)})
    echo "$result"
    grep -Eq ${lib.escapeShellArg (lib.replaceStrings [ "@version@" ] [ (lib.replaceStrings [ "." ] [ "[.]" ] version) ] smokePattern)} <<<"$result"
  '';
  meta = { mainProgram = main; platforms = lib.attrNames recipe.systems; };
}
