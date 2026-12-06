# groundcover CLI. Not in nixpkgs or Homebrew, so it is built from the upstream
# release tarball; bump version and hash together (hash from the release's checksums file).
{ stdenvNoCC, fetchurl }:

stdenvNoCC.mkDerivation rec {
  pname = "groundcover";
  version = "0.22.14";

  src = fetchurl {
    url = "https://github.com/groundcover-com/cli/releases/download/v${version}/groundcover_${version}_darwin_arm64.tar.gz";
    hash = "sha256-LRVunObCObUAM2AKl3fHHIqKnNIr7dUCXOdfqLXYeiA=";
  };

  dontUnpack = true;

  installPhase = ''
    runHook preInstall
    tar -xzf $src groundcover
    install -Dm755 groundcover $out/bin/groundcover
    runHook postInstall
  '';

  meta = {
    description = "groundcover command line tool";
    homepage = "https://github.com/groundcover-com/cli";
    mainProgram = "groundcover";
    platforms = [ "aarch64-darwin" ];
  };
}
