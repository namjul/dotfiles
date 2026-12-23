#!/usr/bin/env -S deno run --allow-all

import {
  assert,
  assertNever,
  file,
  init,
  path,
  stat,
  template,
  variable,
  variables,
  when,
} from "fig";

init(import.meta.dirname);

/** A secret whose plaintext has not been decrypted on this machine: the
 * ciphertext sits beside it, and `wage decrypt` materializes it. */
const skipNotDecrypted = async (source: string, label: string): Promise<boolean> => {
  if ((await stat(source)) !== null) return false;
  if ((await stat(`${source}.encrypted`)) === null) return false;
  console.log(`skip: ${label} (not decrypted; run wage decrypt)`);
  return true;
};

variables(({ identity }) => ({
  files: [
    // root-level files
    ".xprofile",
    "Xresources",
    ".xmobarrc",
    ".togglrc",
    ".bashrc",
    ".fxrc",
    ".todo.cfg",
    ".default-npm-packages",
    ".bash_profile",
    ".vimrc",
    ".stylua.toml",
    ".gitignore_global",
    ".npmrc",
    // individual .config files
    ".config/starship.toml",
    ".config/bash/rc",
    ".config/mimeapps.list",
    ".config/xdg-terminals.list",
    ".claude/settings.json",
    ".pi/agent/extensions",
    ".pi/agent/prompts",
    ".pi/agent/themes",
    ".pi/agent/settings.json",
    ".pi/agent/models.json",
    ".pi/agent/mcp.json",
    ".agents/skills",
    ".config/mise/config.toml",
    ".config/bat/config",
    ".config/git/wienfluss.inc",
    ".gemini/config/skills.json",
    // symlinked directories
    ".xmonad",
    ".config/nono",
    ".config/pitchfork",
    ".config/darkman",
    ".config/shellfirm",
    ".config/environment.d",
    ".config/gtk-4.0",
    ".config/i3",
    ".config/niri",
    ".config/waybar",
    ".config/uwsm",
    ".config/kanshi",
    ".config/tmux",
    ".config/nushell",
    ".config/timewarrior",
    ".config/octofriend",
    ".config/spyglass",
    ".config/xdg-desktop-portal",
    ".config/ripgrep",
    ".config/fish/config.fish",
    ".config/fish/fish_plugins",
    ".config/fish/conf.d",
    ".config/fish/functions",
    ".config/fish/completions",
    ".config/zathura",
    ".config/opencode/opencode.json",
    ".config/opencode/tui.json",
    ".config/yazi",
    ".config/wezterm",
    ".config/fnox",
    ".config/lf",
    ".config/flameshot",
    ".config/alacritty",
    ".config/foot",
    ".config/marksman",
    ".config/ncspot",
    ".config/dunst",
    ".config/mako",
    ".config/wofi",
    ".config/swayosd",
    ".config/swaylock",
    ".local/share/light-mode.d",
    ".local/share/dark-mode.d",
    ".local/share/applications",
    ".local/share/chromium/extensions",
    ".local/bin/mount-shares",
    ".local/bin/keepassxc-wf",
    ".local/bin/toggle-mic-mute",
    ".local/bin/toggle-output-mute",
    ".local/bin/theme-mode",
    ".local/bin/theme-apply",
    ".local/bin/wofi",
    ".local/bin/rofi",
    ".local/bin/btop",
    ".local/bin/file-select-portal",
    ".local/bin/share-via-localsend",
    ".local/bin/share-menu",
    ".local/bin/launch-webapp",
    ".local/bin/webapp-handler-gmail",
    ".local/bin/nvim-open",
    ".local/bin/nvim-ctrl.sh",
    ".local/bin/screenshot-edit",
    ".local/bin/screenshot-watch",
    ".config/ghostty",
    ".config/imv",
    ".config/mpv",
    ".config/vdirsyncer",
    ".config/espanso",
    ".config/todotxt",
    ".config/spaced-inbox/config.txt",
    // hardlinks
    ".config/gammastep/config.ini",
    ".config/glab-cli/readme.md",
    ".config/wireguard/work.conf",
  ],
  templates: [
    ".config/git/config.tmpl",
    ".config/chromium-flags.conf.tmpl",
    ".hgrc.tmpl",
  ],
  agents: [".agents/AGENTS.md"],
  wireguard: [
    ".config/wireguard/work.conf",
  ],
  vcsUserEmail: identity === "namjul" ? "samuel.hobl@gmail.com" : "",
  vcsUserName: identity === "namjul" ? "Samuel Hobl" : "",
}));

if (import.meta.main) {
  const sub = Deno.args[0] as "dir" | "files" | "templates" | "agents";

  switch (sub) {
    case "dir": {
      await file({ path: "~/.config", state: "directory" });
      break;
    }
    case "files": {
      const files = variable.paths("files");

      const hardlinkFiles = new Set([
        ".config/gammastep/config.ini",
      ]);
      const copyFiles = new Set([
        ".bashrc",
        ".bash_profile",
        ".npmrc",
        ".config/git/wienfluss.inc",
        ".config/fish/config.fish",
        ".config/fish/fish_plugins",
        ".config/fish/conf.d",
        ".config/fish/functions",
        ".config/fish/completions",
      ]);
      const skipOnArch = new Set([
        ".config/dunst",
        ".config/i3",
      ]);
      const skipOnDebian = new Set([
        ".config/mako",
        ".config/niri",
        ".config/waybar",
        ".config/uwsm",
        ".config/kanshi",
        ".config/wofi",
        ".config/swayosd",
        ".config/swaylock",
      ]);

      const fishDir = path.home.join(".config", "fish");
      const fishVarsSource = path.aspect
        .join("files", ".config", "fish", "fish_variables")
        .toString();
      const fishVarsDest = fishDir.join("fish_variables").toString();
      await file({ path: fishDir, state: "directory", force: true });
      if (
        (await stat(fishVarsDest)) === null &&
        (await stat(fishVarsSource)) !== null
      ) {
        await file({ path: fishVarsDest, src: fishVarsSource, state: "copy" });
      }

      for (const src of files) {
        const rel = src.toString();
        if (when("arch") && skipOnArch.has(rel)) continue;
        if (when("debian") && skipOnDebian.has(rel)) continue;

        const source = path.aspect.join("files", src).toString();
        if (await skipNotDecrypted(source, rel)) continue;

        const state = hardlinkFiles.has(rel)
          ? "hardlink"
          : copyFiles.has(rel)
          ? "copy"
          : "link";

        await file({
          force: true,
          path: path.home.join(src),
          src: source,
          state,
        });
      }

      // `/etc/wireguard` is read by root, so the config is copied rather than
      // linked; the source is the checkout's plaintext, not the `$HOME` link,
      // so this step does not depend on the loop above having run.
      if (when("arch")) {
        for (const rel of variable.paths("wireguard")) {
          const source = path.aspect.join("files", rel).toString();
          if (await skipNotDecrypted(source, rel.toString())) continue;

          const r = await file({
            force: true,
            mode: "0600",
            path: path("/etc/wireguard", rel.basename.toString()),
            src: source,
            state: "copy",
            sudo: true,
          });
          if (!r.ok) {
            console.warn(
              `warn: skipped /etc/wireguard/${rel.basename} (${r.error.type})`,
            );
          }
        }
      }

      break;
    }
    case "templates": {
      const templates = variable.paths("templates");

      for (const src of templates) {
        await template({
          path: path.home.join(src.strip(".tmpl")),
          src: path.aspect.join("templates", src),
        });
      }
      break;
    }
    case "agents": {
      const destinations = [
        path.home.join(".pi", "agent"),
        path.home.join(".gemini"),
        path.home.join(".claude"),
      ];

      const agents = variable.paths("agents");
      for (const src of agents) {
        for (const dest of destinations) {
          const r = await file({
            force: true,
            path: dest.join(src.basename),
            src: path.aspect.join("files", src),
            state: "link",
          });
          assert.result(r);
        }
      }

      break;
    }
    default:
      assertNever(sub);
  }
}
