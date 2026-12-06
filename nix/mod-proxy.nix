{ self }:
{ config, lib, pkgs, ... }:
let
  cfg = config.services.tinkerglass-mod-proxy;
  package = pkgs.writeShellApplication {
    name = "tinkerglass-mod-proxy";
    runtimeInputs = [ pkgs.nodejs_24 ];
    text = ''
      exec node ${self}/host/proxy/src/main.ts "$@"
    '';
  };
  configFile = pkgs.writeText "mod-proxy.json" (builtins.toJSON cfg.settings);
in
{
  options.services.tinkerglass-mod-proxy = {
    enable = lib.mkEnableOption "tinkerglass mod proxy";
    host = lib.mkOption { type = lib.types.str; default = "127.0.0.1"; };
    port = lib.mkOption { type = lib.types.port; default = 8787; };
    prefix = lib.mkOption { type = lib.types.str; default = ""; };
    settings = lib.mkOption { type = lib.types.attrs; default = { }; description = "proxy config JSON (no secrets)"; };
    environmentFile = lib.mkOption {
      type = lib.types.nullOr lib.types.path; default = null;
      description = "file with GITHUB_TOKEN, TG_PROXY_TOKEN_<HOST>, TG_PROXY_UPLOAD_TOKEN";
    };
  };
  config = lib.mkIf cfg.enable {
    systemd.services.tinkerglass-mod-proxy = {
      wantedBy = [ "multi-user.target" ];
      after = [ "network-online.target" ];
      wants = [ "network-online.target" ];
      serviceConfig = {
        ExecStart = "${package}/bin/tinkerglass-mod-proxy --host=${cfg.host} --port=${toString cfg.port} --dir=/var/lib/tinkerglass-mod-proxy --config=${configFile}"
          + lib.optionalString (cfg.prefix != "") " --prefix=${cfg.prefix}";
        StateDirectory = "tinkerglass-mod-proxy";
        DynamicUser = true;
        NoNewPrivileges = true;
        ProtectSystem = "strict";
        ProtectHome = true;
        PrivateTmp = true;
      } // lib.optionalAttrs (cfg.environmentFile != null) { EnvironmentFile = cfg.environmentFile; };
    };
  };
}
