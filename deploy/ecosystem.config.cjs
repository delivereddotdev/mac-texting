const root = "/Users/demo/.local/share/mac-texting";
const app = "/Users/demo/Applications/MacTexting.app";

module.exports = {
  apps: [
    {
      name: "mac-texting",
      script: `${app}/Contents/MacOS/mac-texting`,
      args: ["serve"],
      interpreter: "none",
      cwd: root,
      autorestart: true,
      restart_delay: 2000,
      kill_timeout: 10000,
      filter_env: true,
      env: {
        TEXTING_DISCLAIM: "1",
        TEXTING_DATA_DIR: `${root}/data`,
        TEXTING_CONTENT_DIR: `${root}/content`,
        TEXTING_IMSG_BIN: "/opt/homebrew/bin/imsg",
        TEXTING_CALENDAR_BIN: `${root}/bin/mac-calendar`,
        TEXTING_PORT: "4317",
        TEXTING_TIMEZONE: "America/Chicago",
        TEXTING_LEADS_ENV_FILE: "/Users/demo/demo-studio/.env.local",
        TEXTING_OPS_URL: "https://ops.example.com",
      },
    },
  ],
};
