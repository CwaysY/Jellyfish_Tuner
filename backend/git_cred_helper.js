// Ephemeral Git credential helper used ONLY by Jellyfish Tuner child git processes.
// Reads the user-authenticated GitHub token exclusively from process.env (never disk/CLI args).
"use strict";

const fs = require("fs");

const action = process.argv[2] || "get";
if (action !== "get") process.exit(0);

const input = fs.readFileSync(0, "utf8");
const kv = {};
for (const ln of input.split(/\r?\n/)) {
  const idx = ln.indexOf("=");
  if (idx > 0) kv[ln.slice(0, idx).trim()] = ln.slice(idx + 1).trim();
}

if (kv.protocol === "https" && kv.host === "github.com" && process.env.JFT_GH_TOKEN) {
  process.stdout.write(`protocol=https\nhost=github.com\nusername=${process.env.JFT_GH_USERNAME || "x-access-token"}\npassword=${process.env.JFT_GH_TOKEN}\n\n`);
}
