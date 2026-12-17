{ config, lib, ... }: {
  options.office.scratch.enable = lib.mkEnableOption "Office scratch";
  config = lib.mkIf config.office.scratch.enable {
    office.agent.instructions.scratch = lib.mkIf (!config.office.opencode.enable) ''
      # Scratch
      Use a named folder per task under `scratch/`. Remove intermediates; leave follow-up
      work for at most a week. No automatic cleanup or retention guarantee.
      Copy lasting evidence to a durable location and cite that copy, never a scratch path.
    '';
    warnings = lib.optional (!config.office.opencode.enable)
      "office.scratch: plugin undelivered; enable office.opencode.enable";
    office.opencode.bundles.scratch = lib.mkIf config.office.opencode.enable {};
  };
}
