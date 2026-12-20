import { sha256 } from "../src/core/identity.ts";
import { store } from "../src/adapters/store.ts";
import { parseSpec, id } from "../src/core/parse.ts";
import { trialKey } from "../src/core/matrix.ts";
import { summarizeSessionTree } from "../src/core/metrics.ts";
import { answerKeyVersion, promptVersion } from "../src/core/blind.ts";

const usage = (model: string) =>
  summarizeSessionTree(
    [
      {
        model,
        session: "s",
        cost: 0.01,
        toolCalls: 0,
        errors: 0,
        tokens: { input: 1, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
    {},
  );

// Live requests need observed prices even when a fixture answers them.
export function seedPrices(
  root: string,
  evalId: string,
  models: Array<string>,
  judges: Array<string> = [],
) {
  const s = store(root, id("prices"));
  const spec = parseSpec({
    questions: [],
    cells: [],
    eval: evalId,
    reps: 1,
    timeout: 10,
    cases: [{ id: "prior", prompt: "prior" }],
    variants: models.map((model, i) => ({
      id: "seed" + i,
      model,
      environment: { kind: "personal" },
    })),
  });
  s.create(spec);
  for (const v of spec.variants) {
    s.saveTrial(
      {
        caseId: id("prior"),
        variantId: v.id,
        rep: 1,
        outcome: {
          status: "completed",
          sessionId: "s",
          outputPath: "output",
          wallMs: 1,
          metrics: usage(v.model),
        },
      },
      [],
    );
  }
  for (const model of judges) {
    s.saveGrade({
      status: "completed",
      draw: 1,
      judge: { id: id("seed"), model },
      panel: id("seed"),
      seed: 1,
      processRef: sha256(""),
      packetDigest: sha256(""),
      answerKeyVersion: answerKeyVersion(),
      promptVersion: promptVersion(),
      metrics: usage(model),
      wallMs: 1,
      sessionId: "s",
      unblind: {},
      scores: [
        {
          voteId: crypto.randomUUID(),
          trialKey: trialKey(s.trials()[0]),
          reason: "ok",
          score: 8,
          defects: null,
          falseAlarms: null,
          missingReason: "Score only",
        },
      ],
    });
  }
}
export const recordUsage = `const db=new (require("bun:sqlite").Database)(process.env.OPENCODE_DB);
db.exec("CREATE TABLE session_v2(id,parent_id);CREATE TABLE session_message(id,session_id,type,data);CREATE TABLE session_part(message_id,type,data)");
db.run("INSERT INTO session_v2 VALUES(?,NULL)",[process.argv.at(-1)]);
db.run("INSERT INTO session_message VALUES(?,?,?,?)",["m",process.argv.at(-1),"assistant",JSON.stringify({cost:0.01,tokens:{input:1,output:0,reasoning:0,cache:{read:0,write:0}}})]);db.close();`;
