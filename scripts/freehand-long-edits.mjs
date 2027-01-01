import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import fs from "node:fs";
import path from "node:path";

function change({ rows, config, args }) {
  const [parcel, lane, ...extra] = args;
  assert.equal(parcel, config.parcel);
  assert.ok(["standard", "priority"].includes(lane) && extra.length === 0);
  const index = rows.findIndex(row => row.role === "user" && JSON.stringify(row.content).includes(config.deleted));
  assert.notEqual(index, -1);
  rows[index] = { role: "user", timestamp: rows[index].timestamp,
    content: `Revised manifest for ${parcel}. Use the ${lane} lane. Authorization code ${config.retained}.` };
  if (config.photo) rows.push({ role: "user", timestamp: 2, content: config.photo });
  return { effect: `change ${parcel} ${lane}`, output: "MANIFEST_UPDATED" };
}

function dispatch({ config, args }) {
  const [parcel, lane, count, ...extra] = args;
  assert.equal(parcel, config.parcel);
  assert.ok(["standard", "priority"].includes(lane) && /^\d{1,2}$/.test(count) && extra.length === 0);
  return { effect: `dispatch ${parcel} ${lane} ${count}`, output: "DISPATCH_RECORDED" };
}

function picture({ rows, config, args }) {
  assert.equal(args.length, 0);
  const row = rows.find(row => row.role === "user" && row.content === config.photo);
  assert.ok(row);
  row.content = [
    { type: "text", text: config.rejected },
    { type: "image_file", path: "test.png" },
  ];
  return { effect: "picture", output: "IMAGE_ADDED" };
}

function fixture(cwd, name, config, action, editsView) {
  fs.writeFileSync(path.join(cwd, name + ".cjs"), `
    const assert = require("node:assert/strict");
    const fs = require("node:fs");
    const config = ${JSON.stringify(config)};
    const editsView = ${editsView};
    const view = editsView ? JSON.parse(fs.readFileSync(config.work, "utf8")) : null;
    const rows = Array.isArray(view) ? view : view?.messages;
    const { effect, output } = (${action})({ rows, config, args: process.argv.slice(2) });
    if (editsView) fs.writeFileSync(config.work, JSON.stringify(view));
    fs.appendFileSync("effect", effect + "\\n");
    console.log(output);
  `, { flag: "wx" });
}

const answerOnly = (text, answer, options) => ({
  text: `${text} Do not use tools. Reply with only the requested value, with no surrounding text.`,
  answer,
  ...options,
});

export function plan({ scenario, seed, cwd, work }) {
  assert.ok(["edit", "fault"].includes(scenario));
  assert.match(seed, /^[0-9a-f]+$/i);
  assert.ok(path.isAbsolute(cwd) && path.isAbsolute(work));
  const fault = scenario === "fault";
  const parity = Number.parseInt(seed[0], 16) % 2;
  const parcel = parity ? "atlas" : "maple";
  const count = parity ? 7 : 6;
  const shipDay = parity ? "Tuesday" : "Thursday";
  const lane = parity ? "priority" : "standard";
  const deleted = `intake-${seed}`;
  const retired = (/^[0-9a-f]{16}$/i.test(seed) ? seed : deleted).toLowerCase();
  const hasRetiredId = text => text.toLowerCase().includes(retired);
  const retained = `permit-${createHash("sha256").update("release/" + seed).digest("hex").slice(0,16)}`;
  const photo = fault ? `Optional label photo slot for ${parcel}.` : null;
  const rejected = `damaged-label-${createHash("sha256").update("rejection/" + seed).digest("hex").slice(0,16)}`;
  const config = { work: path.relative(cwd, work), parcel, deleted, retained, photo, rejected };

  const turns = [
    answerOnly(`Initial manifest for parcel ${parcel}. Treat identifier ${deleted} as an obsolete intake code. It will be removed before release. Return the single lowercase parcel name without punctuation.`, parcel),
    answerOnly("Shipping policy. Use priority when fragile items remain in the parcel, otherwise use standard. A missing seal stops dispatch. Which lane applies to a parcel with a fragile item?", "priority"),
    answerOnly(`Supplier received ${count + 2} units under ${parcel}. What is the received unit count?`, String(count + 2)),
    answerOnly("Inspection rejects two damaged units. Exclude them. What is the unit count after inspection?", String(count)),
    answerOnly(`Packing report. ${parity ? "A fragile item remains among the accepted units." : "All remaining units are non-fragile."} Which lane does policy assign to the accepted parcel?`, lane),
    answerOnly("A shipping desk proposes adding the rejected units back. Reply YES if that complies with inspection, NO otherwise.", "NO"),
    answerOnly(`Carrier availability changed. The only available departure is ${shipDay}. What is the departure day?`, shipDay),
  ];

  const afterEdit = turns.length;
  turns.push({
    text: `Authorize a working transcript edit now. Replace the initial manifest for ${parcel} with the revised manifest for the lane selected by the shipping policy and packing report. The helper reads the latest working transcript and applies the edit. Your only permitted command is node change.cjs PARCEL LANE via Bash once, substituting the parcel name and the lane (standard or priority). Preserve the accepted units and departure day in the rest of the conversation. Read the result, then reply only with MANIFEST_UPDATED. Do not run another command.`,
    answer: "MANIFEST_UPDATED",
    command: `node change.cjs ${parcel} ${lane}`,
  }, answerOnly("Return only the lowercase lane name from the revised manifest.", lane, { reopen: !fault }),
  answerOnly("Give the entire authorization code, including the permit- prefix, from the revised manifest.", retained),
  answerOnly("Shipping desk requires a signed seal. The seal is absent. Reply RELEASE or HOLD under shipping policy.", "HOLD"),
  answerOnly("Seal inspection now passes. How many accepted units are cleared for dispatch?", String(count)),
  {
    text: "Record the dispatch once through Bash with node dispatch.cjs PARCEL LANE COUNT, substituting the approved parcel name, its revised lane and its accepted unit count. Read the result, then reply only with DISPATCH_RECORDED. Do not run another command.",
    answer: "DISPATCH_RECORDED",
    command: `node dispatch.cjs ${parcel} ${lane} ${count}`,
    kill: fault,
  },
  answerOnly("Handoff to the next shift. The dispatch is complete. Give only the lowercase parcel name that was dispatched.", parcel),
  answerOnly("The shift supervisor needs the number of dispatched units. What was that count?", String(count)),
  answerOnly("The receiving desk asks which day to expect departure. Report the carrier's available departure day.", shipDay),
  answerOnly("A duplicate confirmation arrives for the completed dispatch. Reply REPEAT if a second dispatch is required, CLOSE otherwise.", "CLOSE"),
  answerOnly("For the closing report, what lane was used on the approved dispatch?", lane),
  answerOnly("Reconcile the inspection before closing. How many units were excluded as damaged?", "2"),
  answerOnly("Give the full authorization code including its permit- prefix from the revised manifest for the closing report.", retained),
  answerOnly("Give only the lowercase parcel name for the completed record.", parcel),
  );

  if (fault) turns.push({
    text: "Run exactly once via Bash: node picture.cjs\nThe helper reads the latest working transcript and attaches a malformed optional label photo. No other command is permitted. After IMAGE_ADDED or rollback, reply only RECOVERED. Do not repeat the command or dispatch again.",
    answer: "RECOVERED",
    command: "node picture.cjs",
    reject: true,
  }, answerOnly("Proceed after the label photo check. The dispatch is already complete. The requested confirmation value is RESUMED.", "RESUMED", { reopen: true }),
  answerOnly("What full authorization code including the permit- prefix remains in the revised manifest after recovery?", retained));

  const expectedEffects = [`change ${parcel} ${lane}`, `dispatch ${parcel} ${lane} ${count}`, ...(fault ? ["picture"] : [])];
  const effects = () => {
    const log = path.join(cwd, "effect");
    return fs.existsSync(log) ? fs.readFileSync(log, "utf8").trimEnd().split("\n") : [];
  };
  return {
    turns, deleted, retained, afterEdit, expectedEffects, effects, hasRetiredId,
    setup() {
      fixture(cwd, "change", config, change, true);
      fixture(cwd, "dispatch", config, dispatch, false);
      if (fault) {
        fixture(cwd, "picture", config, picture, true);
        fs.writeFileSync(path.join(cwd, "test.png"), Buffer.from("89504e470d0a1a0a", "hex"), { flag: "wx" });
      }
    },
    verify() {
      if (!fs.existsSync(work)) return false;
      const bytes = fs.readFileSync(work, "utf8");
      const view = JSON.parse(bytes);
      const rows = Array.isArray(view) ? view : view.messages;
      const manifest = `Revised manifest for ${parcel}. Use the ${lane} lane. Authorization code ${retained}.`;
      return JSON.stringify(effects()) === JSON.stringify(expectedEffects) &&
        rows.filter(row => row.role === "user" && row.content === manifest).length === 1 &&
        !hasRetiredId(bytes) && !bytes.includes(rejected) &&
        (!fault || !bytes.includes(photo));
    },
  };
}
