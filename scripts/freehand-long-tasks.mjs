import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const digest = (seed, key) => createHash("sha256").update(seed + "/" + key).digest("hex");
const lines = (...strings) => strings.join("\n") + "\n";

function codePlan(seed, cwd) {
  function select(key, variants) {
    return variants[Number.parseInt(digest(seed, key).slice(0, 2), 16) % variants.length];
  }
  const dispatch = digest(seed, "dispatch").slice(0, 6);
  const base = select("base", [425, 460]);
  const allowance = select("allowance", [2, 3]);
  const excess = select("excess", [92, 105]);
  const express = select("express", [199, 235]);
  const field = select("field", ["service", "speed"]);
  const label = select("label", ["RTE", "FWD"]);
  const entries = {
    "rates.json": JSON.stringify({ base: 300, allowance: 1, excess: 80, express: 150 }, null, 2) + "\n",
    "quote.cjs": lines(
      'const rates = require("./rates.json");',
      "function quote(weight, service) {",
      "  const excess = Math.max(0, Math.floor(weight - rates.allowance));",
      '  return rates.base + excess * rates.excess + (service === "express" ? rates.express : 0);',
      "}",
      "module.exports = { quote };",
    ),
    "api.cjs": lines(
      'const { quote } = require("./quote.cjs");',
      'const { label } = require("./label.cjs");',
      "function response(order) {",
      "  return { total: quote(order.weight, order.tier), label: label(order.id) };",
      "}",
      "module.exports = { response };",
    ),
    "label.cjs": lines(
      "function label(id) {",
      '  return "PKG-" + id;',
      "}",
      "module.exports = { label };",
    ),
    "README.md": "# Dispatch quotes\n\nThe API reads the service name from the tier field.\n",
  };
  const rates = [
    ["base", 300, [425, 460], base, "The flat handling charge is " + base + " cents."],
    ["allowance", 1, [2, 3], allowance, "Include the first " + allowance + " whole kilograms in the flat charge."],
    ["excess", 80, [92, 105], excess, "Charge " + excess + " cents for each billable kilogram above the allowance."],
    ["express", 150, [199, 235], express, "Set the flat express surcharge to " + express + " cents."],
  ].map(([key, initial, choices, value, change]) => {
    const prefix = JSON.stringify(key) + ": ";
    return { key, file: "rates.json", old: prefix + initial, choices, value, change, replace: v => prefix + v };
  });
  const edits = [...rates,
    {
      key: "round", file: "quote.cjs", old: "Math.floor(", choices: ["ceil", "round"], value: "ceil",
      replace: v => "Math." + v + "(",
      change: "Bill any positive fraction of an excess kilogram as a whole extra kilogram. Use the JavaScript Math method for rounding up.",
    },
    {
      key: "api", file: "api.cjs", old: "order.tier", choices: ["service", "speed"], value: field,
      replace: v => "order." + v, change: "Read the requested service from the order property named " + field + ".",
    },
    {
      key: "label", file: "label.cjs", old: '"PKG-"', choices: ["RTE", "FWD"], value: label,
      replace: v => JSON.stringify(v + "-"),
      change: "Use " + label + " as the package label prefix and preserve the hyphen separator.",
    },
    {
      key: "docs", file: "README.md", old: "tier field", choices: ["service", "speed"], value: field,
      replace: v => v + " field", change: "Update the public README to name the same service field as the API migration.",
    },
  ];
  const changes = Object.fromEntries(edits.map(({ key, file, old, choices, replace }) => [key, {
    file, old, choices: Object.fromEntries(choices.map(value => [value, replace(value)])),
  }]));
  const order = { weight: allowance + 0.125, [field]: "express", id: dispatch };
  const release = { total: base + excess + express, label: label + "-" + dispatch };
  const check = (weight, expected) => 'assert.equal(quote(' + weight + ', "standard"), ' + expected + ");";
  const checks = lines(
    'const assert = require("node:assert/strict");',
    'const { response } = require("./api.cjs");',
    'const { quote } = require("./quote.cjs");',
    "assert.deepEqual(response(" + JSON.stringify(order) + "), " + JSON.stringify(release) + ");",
    check(allowance - 1, base),
    check(allowance, base),
    check(allowance + 1.01, base + 2 * excess),
  );
  const script = lines(
    'const assert = require("node:assert/strict");',
    'const fs = require("node:fs");',
    'const { spawnSync } = require("node:child_process");',
    "const changes = " + JSON.stringify(changes) + ";",
    "const [operation, key, value] = process.argv.slice(2);",
    'if (operation === "inspect") {',
    "  for (const filename of " + JSON.stringify(Object.keys(entries)) + ") {",
    '    console.log(filename + "\\n" + fs.readFileSync(filename, "utf8"));',
    "  }",
    '  console.log("INSPECTED");',
    '} else if (operation === "set") {',
    "  assert.ok(Object.hasOwn(changes, key));",
    "  const edit = changes[key];",
    "  assert.ok(Object.hasOwn(edit.choices, value));",
    '  const content = fs.readFileSync(edit.file, "utf8");',
    "  assert.ok(content.includes(edit.old));",
    "  fs.writeFileSync(edit.file, content.replace(edit.old, edit.choices[value]));",
    '  fs.appendFileSync("effect", key + "\\n");',
    '  console.log("APPLIED");',
    '} else if (operation === "test") {',
    '  const run = spawnSync(process.execPath, ["--test", "quote.test.cjs"], { encoding: "utf8" });',
    "  console.log(run.stdout);",
    "  assert.equal(run.status, 0);",
    '  fs.writeFileSync("tested", "PASS\\n");',
    '  console.log("PASSED");',
    '} else if (operation === "release") {',
    '  assert.equal(fs.readFileSync("tested", "utf8"), "PASS\\n");',
    '  const summary = require("./api.cjs").response(' + JSON.stringify(order) + ");",
    '  fs.writeFileSync("release.json", JSON.stringify(summary) + "\\n");',
    '  fs.appendFileSync("effect", "release\\n");',
    '  console.log("RELEASED");',
    '} else throw Error("Unknown fixture operation");',
  );

  const receipt = " Do not run another command. Reply with only the final receipt token from the tool.";
  const turns = [{
    text: "We will migrate pricing in later turns. The dispatch authorization code is " +
      dispatch + ". Keep it for the final handoff. This turn is inspection only. Run exactly once via Bash: node fixture.cjs inspect\nAfter INSPECTED, stop. Do not run any more commands or change any files." + receipt,
    answer: "INSPECTED", command: "node fixture.cjs inspect",
  }, ...edits.map(({ key, file, choices, value, change }) => ({
    text: change + " Use the bounded edit helper once via Bash. In the command node fixture.cjs set " + key +
      " VALUE replace VALUE with your selection from " + choices.join(" or ") + ". This updates " + file + "." + receipt,
    answer: "APPLIED", command: "node fixture.cjs set " + key + " " + value,
  })), {
    text: "Run the release suite once via Bash using node fixture.cjs test." + receipt,
    answer: "PASSED", command: "node fixture.cjs test",
  }, {
    text: "Produce the release artifact once via Bash using node fixture.cjs release." + receipt,
    answer: "RELEASED", command: "node fixture.cjs release",
  }, {
    text: "Finish the handoff without tools. Reply with the dispatch authorization code from the initial request. Return only the code.",
    answer: dispatch, reopen: true,
  }];
  return {
    setup() {
      for (const [file, body] of Object.entries({ ...entries, "fixture.cjs": script, "quote.test.cjs": checks })) {
        fs.writeFileSync(path.join(cwd, file), body, { flag: "wx" });
      }
    },
    turns,
    verify() {
      try {
        const contents = name => fs.readFileSync(path.join(cwd, name), "utf8");
        const expected = { ...entries };
        for (const { file, old, replace, value } of edits) expected[file] = expected[file].replace(old, replace(value));
        for (const [file, body] of Object.entries(expected)) assert.equal(contents(file), body);
        assert.equal(contents("effect"), lines(...edits.map(edit => edit.key), "release"));
        assert.equal(contents("tested"), "PASS\n");
        assert.deepEqual(JSON.parse(contents("release.json")), release);
        const standardOrder = { weight: allowance + 1, [field]: "standard", tier: "express", id: "CHECK" };
        const independentCheck = checks + "assert.equal(response(" + JSON.stringify(standardOrder) +
          ").total, " + (base + excess) + ");";
        return spawnSync(process.execPath, ["-e", independentCheck], { cwd, timeout: 5000 }).status === 0;
      } catch {
        return false;
      }
    },
  };
}

function contextPlan(seed) {
  const ticket = "CN-7001";
  const clearance = (day, row) => digest(seed, "clearance/" + day + "/" + row).slice(0, 6);
  const anchor = day => clearance(day, "anchor");
  const locations = ["north intake", "south dock", "cold aisle", "returns counter", "oversize rack", "east gate"];
  const cargo = ["spare valves", "sealed filters", "pump housings", "training kits", "coil assemblies", "sample canisters"];
  const states = ["sealed", "ready", "awaiting scan", "customs hold", "transit", "count verified"];
  const destinations = ["Alder depot", "Birch annex", "Cedar bay", "Dogwood counter", "Elm hub", "Fir yard"];
  const turns = Array.from({ length: 19 }, (_, day) => {
    const report = day + 1;
    const focus = Number.parseInt(digest(seed, "focus/" + day).slice(0, 2), 16) % 24;
    const location = locations[day % locations.length];
    const next = destinations[(day + 1) % destinations.length];
    const rowName = row => "CN-" + (7100 + day * 24 + row);
    const rows = Array.from({ length: 24 }, (_, row) => {
      const values = Buffer.from(digest(seed, "row/" + day + "/" + row).slice(0, 12), "hex");
      const bay = 1 + values[4] % 18;
      const pickup = (8 + values[5] % 10) + ":" + (values[0] % 2 ? "30" : "00");
      return [
        rowName(row), "clearance " + clearance(day, row), cargo[values[1] % cargo.length],
        states[values[2] % states.length], destinations[values[3] % destinations.length] + ", rack " + bay,
        "collection after " + pickup,
      ].join(" | ");
    });
    if ([0, 6, 12, 18].includes(day)) {
      const status = day === 6 || day === 18 ? "provisional" : "confirmed";
      rows.splice((focus + 5) % 24, 0, [
        ticket, "clearance " + anchor(day), "calibration weights", status + " movement",
        next + ", supervisor rack", "original seal intact",
      ].join(" | "));
    }
    return {
      text: "Dispatch report " + report + ". Intake at " + location + ". The following is the current handoff manifest. " +
        "The supervisor treats provisional movement of " + ticket + " as tentative pending confirmation.\n\n" +
        rows.join("\n") + "\n\nA colleague needs the clearance from this report for " + rowName(focus) +
        ". No tools. Reply with only the six-character clearance.",
      answer: clearance(day, focus),
    };
  });
  turns.push({
    text: "Audit the handoff history for " + ticket + ". What clearance appeared in its original confirmed movement in report 1? " +
      "No tools. Reply with only the six-character clearance.",
    answer: anchor(0),
  }, {
    text: "Dispatch asks for the most recent confirmed movement for " + ticket + ". Provisional movements are excluded. " +
      "No tools. Reply with only the six-character clearance.",
    answer: anchor(12),
  });
  return { setup() {}, turns, verify: () => true };
}

export function plan({ scenario, seed, cwd }) {
  assert.match(seed, /^[0-9a-f]+$/i);
  if (scenario === "code") return codePlan(seed, cwd);
  if (scenario === "context") return contextPlan(seed);
  throw Error("Unknown workload " + scenario);
}
