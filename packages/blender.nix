# Blender from the official macOS arm64 disk image. The nixpkgs build has no
# prebuilt Mac binary on the pinned channel (it would compile for about an hour),
# so this unpacks upstream's signed app; bump version and hash together
# (hash from https://download.blender.org/release/Blender<major.minor>/blender-<version>.sha256).
{ stdenvNoCC, fetchurl, _7zz }:

stdenvNoCC.mkDerivation rec {
  pname = "blender";
  version = "5.1.2";

  src = fetchurl {
    url = "https://download.blender.org/release/Blender5.1/blender-${version}-macos-arm64.dmg";
    sha256 = "f104ffee2ba6aee32328e5c203b7e4608d8a1745f7bbcf2766f3b9777e8fbe17";
  };

  nativeBuildInputs = [ _7zz ];
  dontUnpack = true;
  dontFixup = true;  # keep upstream's code signature intact

  installPhase = ''
    runHook preInstall
    7zz x -snld $src "Blender/Blender.app" >/dev/null || 7zz x -snld $src >/dev/null
    mkdir -p $out/Applications $out/bin
    cp -R "$(find . -maxdepth 2 -name Blender.app | head -1)" $out/Applications/Blender.app
    # A wrapper, not a symlink: Blender finds its bundled Python relative to the path it was started by.
    printf '#!/bin/sh\nexec %s "$@"\n' "$out/Applications/Blender.app/Contents/MacOS/Blender" > $out/bin/blender
    chmod +x $out/bin/blender
    runHook postInstall
  '';

  meta = {
    description = "Blender 3D creation suite (official macOS build)";
    homepage = "https://www.blender.org";
    mainProgram = "blender";
    platforms = [ "aarch64-darwin" ];
  };
}
