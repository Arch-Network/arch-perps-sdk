import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

it("cleans stale code and installs the packed SDK outside the private workspace", () => {
  const consumer = mkdtempSync(join(tmpdir(), "arch-perps-consumer-"));
  try {
    writeFileSync(join(root, "dist/stale-module.js"), "throw new Error('stale output');\n");
    execFileSync("npm", ["run", "build"], { cwd: root, stdio: "pipe" });
    type Artifact = { filename: string; files: { path: string }[]; bundled: string[] };
    const packed = JSON.parse(execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", consumer], { cwd: root, encoding: "utf8" })) as Artifact[] | Record<string, Artifact>;
    const artifact = (Array.isArray(packed) ? packed : Object.values(packed))[0];
    assert.ok(artifact);
    assert.ok(!artifact.files.some(file => file.path === "dist/stale-module.js"));
    assert.ok(!artifact.files.some(file => /^(src|test|scripts)\//.test(file.path)));
    assert.ok(!artifact.bundled.includes("@arch-network/swap-router-sdk"));
    assert.ok(!artifact.files.some(file => /^dist\/internal\/(lending|router|analytics|profile|invites|clamm|propamm|deposit|registry)\//.test(file.path)));
    writeFileSync(join(consumer, "package.json"), JSON.stringify({ private: true, type: "module" }));
    execFileSync("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", join(consumer, artifact.filename)], { cwd: consumer, stdio: "pipe" });
    const result = execFileSync(process.execPath, ["--input-type=module", "-e", `
      import { createPerpsSdk } from '@arch-network/perps-sdk';
      import metadata from '@arch-network/perps-sdk/package.json' with { type: 'json' };
      if (!metadata.dependencies['@arch-network/arch-sdk'] || metadata.dependencies['@saturnbtcio/arch-sdk']) throw new Error('wrong chain dependency');
      const upstream = {baseUrl:'https://unused.invalid'};
      const sdk = createPerpsSdk({networkId:'mainnet', fetch:()=>{throw new Error('unexpected HTTP')}, indexerRpc:upstream, indexerRest:upstream, validatorRpc:upstream});
      if (Object.keys(sdk).sort().join(',') !== 'perps,registry') throw new Error('wrong public surface');
      for (const name of ['placeOrder','apiKeys','approveApiKey','revokeApiKey','builders','approveBuilderFee','makerQuotes','fund','withdraw','closeAll']) {
        if (typeof sdk.perps[name] !== 'function') throw new Error('missing '+name);
      }
      sdk.perps.createAgent();
      console.log('isolated consumer passed');
    `], { cwd: consumer, encoding: "utf8" });
    assert.match(result, /isolated consumer passed/);
  } finally { rmSync(consumer, { recursive: true, force: true }); }
}, 120_000);
