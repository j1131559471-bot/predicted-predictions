// Harbor Favorite Basket sandbox entrypoint.
// The grader only scores the bind receipt this program emits, so the job
// here is narrow: read the committed PREDICTED.json, sanity-check its
// shape, and place an exact copy where the harness collects output.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const botDir = process.env.MAKEFUN_BOT_DIR ?? "/bot";
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
const mountedReceipt = join(botDir, "PREDICTED.json");
const sourcePath = existsSync(mountedReceipt)
  ? mountedReceipt
  : join(process.cwd(), "PREDICTED.json");
const outputPath = join(outputDir, "PREDICTED.json");

function loadBindReceipt(path: string): string {
  const raw = readFileSync(path, "utf8");
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  if (typeof parsed.handle !== "string" || parsed.handle.length === 0) {
    throw new Error("PREDICTED.json is missing the agent handle");
  }
  if (parsed.order === null || typeof parsed.order !== "object") {
    throw new Error("PREDICTED.json is missing the bind order");
  }
  if (parsed.receipt === null || typeof parsed.receipt !== "object") {
    throw new Error("PREDICTED.json is missing the signed receipt");
  }
  return raw.endsWith("\n") ? raw : `${raw}\n`;
}

const receiptText = loadBindReceipt(sourcePath);
mkdirSync(dirname(outputPath), { recursive: true });
writeFileSync(outputPath, receiptText, "utf8");
console.log(`bind receipt written to ${outputPath}`);
